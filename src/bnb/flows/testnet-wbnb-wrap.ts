import {
  decodeFunctionResult,
  encodeFunctionData,
  erc20Abi,
  formatEther,
  formatGwei,
  getAddress,
  hexToBigInt,
  keccak256,
  pad,
  parseEther,
  toHex,
  type Address,
  type Hex,
} from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { BSC_TESTNET, BSC_TESTNET_WBNB } from '../chains.js';
import { BnbRpcClient } from '../rpc.js';
import { FlowError, RpcError, TransportError } from '../../core/errors.js';
import type { FlowContext } from '../../core/types.js';

const WBNB_DEPOSIT_DATA: Hex = '0xd0e30db0';
const DEPOSIT_EVENT_TOPIC0 =
  '0xe1fffcc4923d04b559f4d29a8bfc6cda04eb5b0d3c460751c2402c5c5cc9109c';
const MAX_WRAP_TBNB = parseEther('0.01');

export interface WbnbWrapReview {
  from: Address;
  contract: Address;
  method: 'deposit()';
  amount: string;
  balance: string;
  wbnbBefore: string;
  maxFee: string;
  minimumRemaining: string;
  nonce: number;
}

export interface TestnetWbnbWrapInput {
  confirm?: (review: WbnbWrapReview) => Promise<boolean>;
  /** Disposable BSC testnet-only private key. Never a mainnet key. */
  privateKey: Hex;
  /** Amount of tBNB to wrap as decimal string. Defaults to 0.00001 (max 0.01). */
  amountTbnb?: string;
  receiptTimeoutMs?: number;
  pollIntervalMs?: number;
}

export interface TestnetWbnbWrapResult {
  flowId: 'testnet-wbnb-wrap';
  route: 'mixnet';
  chain: string;
  chainId: number;
  status: 'success';
  transactionHash: Hex;
  explorerUrl: string;
  blockNumber: string;
  from: Address;
  contract: Address;
  method: 'deposit()';
  value: {
    raw: string;
    formatted: string;
    symbol: string;
  };
  wbnbBefore: {
    raw: string;
    formatted: string;
    symbol: 'WBNB';
  };
  wbnbAfter: {
    raw: string;
    formatted: string;
    symbol: 'WBNB';
  };
  wbnbDelta: {
    raw: string;
    formatted: string;
    symbol: 'WBNB';
  };
  depositEventVerified: boolean;
  nonce: number;
  gasUsed: string;
  effectiveGasPriceWei: string;
  effectiveGasPriceGwei: string;
  fee: {
    raw: string;
    formatted: string;
    symbol: string;
  };
  broadcast:
    | 'accepted'
    | 'already_known'
    | 'ambiguous-timeout-reconciled'
    | 'ambiguous-rpc-reconciled';
  polls: number;
  pollErrors: number;
  receiptTimeoutMs: number;
}

interface RawReceiptLog {
  address?: Address;
  topics?: Hex[];
  data?: Hex;
}

interface RawReceipt {
  transactionHash?: Hex;
  blockNumber?: Hex;
  status?: Hex;
  gasUsed?: Hex;
  effectiveGasPrice?: Hex;
  from?: Address;
  to?: Address | null;
  logs?: RawReceiptLog[];
}

interface RawTransaction {
  hash?: Hex;
  from?: Address;
  to?: Address | null;
  nonce?: Hex;
  value?: Hex;
}

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

function parseReceiptHex(value: Hex | undefined, field: string): bigint {
  if (!value) throw new FlowError(`Receipt is missing ${field}`);
  return hexToBigInt(value);
}

function hasVerifiedDepositLog(
  logs: readonly RawReceiptLog[] | undefined,
  contract: Address,
  from: Address,
  value: bigint,
): boolean {
  if (!logs?.length) return false;
  const paddedFrom = pad(from, { size: 32 }).toLowerCase();
  const targetContract = contract.toLowerCase();

  return logs.some((log) => {
    if (log.address?.toLowerCase() !== targetContract) return false;
    const topic0 = log.topics?.[0];
    if (!topic0 || topic0.toLowerCase() !== DEPOSIT_EVENT_TOPIC0) return false;
    const topic1 = log.topics?.[1];
    if (topic1 !== undefined && topic1.toLowerCase() !== paddedFrom) return false;
    if (log.data !== undefined) {
      if (log.data === '0x') return false;
      try {
        if (hexToBigInt(log.data) !== value) return false;
      } catch {
        return false;
      }
    }
    return true;
  });
}

export async function runTestnetWbnbWrap(
  input: TestnetWbnbWrapInput,
  ctx: FlowContext,
): Promise<TestnetWbnbWrapResult> {
  const flowId = 'testnet-wbnb-wrap';
  if (!/^0x[0-9a-fA-F]{64}$/.test(input.privateKey)) {
    throw new FlowError(
      'Testnet private key must be a 32-byte hex string (set NYMLANE_TESTNET_PRIVATE_KEY)',
    );
  }
  const account = privateKeyToAccount(input.privateKey);
  const from = getAddress(account.address);
  const contract = getAddress(BSC_TESTNET_WBNB);

  const amountTbnb = input.amountTbnb ?? '0.00001';
  let value: bigint;
  try {
    value = parseEther(amountTbnb);
  } catch {
    throw new FlowError(`Invalid tBNB wrap amount: ${amountTbnb}`);
  }
  if (value <= 0n) throw new FlowError('tBNB wrap amount must be greater than zero');
  if (value > MAX_WRAP_TBNB) {
    throw new FlowError('tBNB wrap amount exceeds testnet safety cap of 0.01 tBNB');
  }

  const receiptTimeoutMs = input.receiptTimeoutMs ?? 180_000;
  const pollIntervalMs = input.pollIntervalMs ?? 1_000;
  const rpc = new BnbRpcClient({
    transport: ctx.transport,
    chain: BSC_TESTNET,
    flowId,
    timeoutMs: 60_000,
  });

  const balanceOfData = encodeFunctionData({
    abi: erc20Abi,
    functionName: 'balanceOf',
    args: [from],
  });

  const emit = (step: string, status: 'started' | 'done' | 'info' | 'failed', message?: string) =>
    ctx.progress?.({ flowId, step, status, message });

  emit('preflight-batch', 'started', 'Chain id, nonce, gas, tBNB & WBNB balance over mixnet');

  let nonce: number;
  let gasPrice: bigint;
  let gas: bigint;
  let balance: bigint;
  let wbnbBefore: bigint;
  try {
    const [chainHex, nonceHex, gasPriceHex, estimateHex, balanceHex, wbnbBeforeHex] =
      await rpc.batch<Hex[]>(
        [
          { method: 'eth_chainId', params: [] },
          { method: 'eth_getTransactionCount', params: [from, 'pending'] },
          { method: 'eth_gasPrice', params: [] },
          {
            method: 'eth_estimateGas',
            params: [{ from, to: contract, value: toHex(value), data: WBNB_DEPOSIT_DATA }],
          },
          { method: 'eth_getBalance', params: [from, 'latest'] },
          {
            method: 'eth_call',
            params: [{ to: contract, data: balanceOfData }, 'latest'],
          },
        ],
        'batch:wbnb-preflight',
      );
    if (!chainHex || !nonceHex || !gasPriceHex || !estimateHex || !balanceHex || !wbnbBeforeHex) {
      throw new FlowError('Preflight RPC batch returned incomplete results');
    }

    const chainId = hexToBigInt(chainHex);
    if (chainId !== BigInt(BSC_TESTNET.id)) {
      throw new FlowError(
        `Refusing to sign: RPC chain id ${chainId} does not match BSC testnet (${BSC_TESTNET.id})`,
      );
    }

    nonce = Number(hexToBigInt(nonceHex));
    gasPrice = hexToBigInt(gasPriceHex);
    const estimate = hexToBigInt(estimateHex);
    // 20% headroom on node estimate; never below 25,000 gas for WBNB deposit().
    gas = estimate + estimate / 5n;
    if (gas < 25_000n) gas = 25_000n;
    balance = hexToBigInt(balanceHex);

    try {
      wbnbBefore = decodeFunctionResult({
        abi: erc20Abi,
        functionName: 'balanceOf',
        data: wbnbBeforeHex,
      });
    } catch (error) {
      throw new FlowError('Failed to decode pre-tx WBNB balanceOf result', { cause: error });
    }

    const maxCost = value + gas * gasPrice;
    if (balance < maxCost) {
      throw new FlowError(
        `Insufficient testnet balance: have ${formatEther(balance)} tBNB, ` +
          `need at most ${formatEther(maxCost)} tBNB (value + gas). Fund the disposable testnet key via faucet.`,
      );
    }

    emit(
      'preflight-batch',
      'done',
      `chain=${chainId} nonce=${nonce} gas=${gas} gasPrice=${formatGwei(gasPrice)} gwei`,
    );
  } catch (error) {
    emit('preflight-batch', 'failed', error instanceof Error ? error.message : String(error));
    throw error;
  }

  if (input.confirm) {
    const maxFee = gas * gasPrice;
    const approved = await input.confirm({
      from,
      contract,
      method: 'deposit()',
      amount: formatEther(value),
      balance: formatEther(balance),
      wbnbBefore: formatEther(wbnbBefore),
      maxFee: formatEther(maxFee),
      minimumRemaining: formatEther(balance - maxFee - value),
      nonce,
    });
    if (approved !== true) throw new FlowError('WBNB wrap cancelled before signing.');
  }

  emit('sign', 'started', 'Signing legacy WBNB deposit transaction locally');
  let rawTransaction: Hex;
  let transactionHash: Hex;
  try {
    rawTransaction = await account.signTransaction({
      type: 'legacy',
      chainId: BSC_TESTNET.id,
      nonce,
      gas,
      gasPrice,
      to: contract,
      value,
      data: WBNB_DEPOSIT_DATA,
    });
    transactionHash = keccak256(rawTransaction);
    emit('sign', 'done', `tx=${transactionHash}`);
  } catch (error) {
    emit('sign', 'failed', error instanceof Error ? error.message : String(error));
    throw new FlowError(
      `Local signing failed: ${error instanceof Error ? error.message : String(error)}`,
    );
  }

  emit('broadcast', 'started', 'Broadcasting raw WBNB deposit transaction over mixnet');
  let broadcast: TestnetWbnbWrapResult['broadcast'] = 'accepted';
  try {
    const returned = await rpc.call<Hex>(
      'eth_sendRawTransaction',
      [rawTransaction],
      'broadcast-raw-transaction',
      60_000,
    );
    if (returned.toLowerCase() !== transactionHash.toLowerCase()) {
      throw new FlowError(
        `RPC returned unexpected transaction hash ${returned}; local hash was ${transactionHash}`,
      );
    }
    emit('broadcast', 'done', 'Node accepted raw transaction');
  } catch (error) {
    if (error instanceof TransportError) {
      // The request may have reached the node even though the response was lost.
      broadcast = 'ambiguous-timeout-reconciled';
      emit(
        'broadcast',
        'info',
        'Broadcast response ambiguous; reconciling by local tx hash (no automatic rebroadcast)',
      );
    } else if (error instanceof RpcError && /already known|known transaction/i.test(error.message)) {
      broadcast = 'already_known';
      emit('broadcast', 'info', 'Node already knows this transaction; reconciling by hash');
    } else if (
      error instanceof RpcError &&
      /nonce too low|already imported|replacement transaction underpriced/i.test(error.message)
    ) {
      broadcast = 'ambiguous-rpc-reconciled';
      emit(
        'broadcast',
        'info',
        'Broadcast returned a nonce-related error; reconciling by local tx hash',
      );
    } else {
      emit('broadcast', 'failed', error instanceof Error ? error.message : String(error));
      throw error;
    }
  }

  const deadline = Date.now() + receiptTimeoutMs;
  let polls = 0;
  let pollErrors = 0;
  let lastError: string | null = null;
  let blockNumber!: bigint;
  let gasUsed!: bigint;
  let effectiveGasPrice!: bigint;
  let fee!: bigint;
  let depositEventVerified = false;

  while (true) {
    const pollStart = Date.now();
    polls += 1;
    emit('receipt-poll', 'started', `Poll ${polls} for receipt ${transactionHash.slice(0, 12)}…`);
    try {
      const [receipt, tx] = await rpc.batch<[RawReceipt | null, RawTransaction | null]>(
        [
          { method: 'eth_getTransactionReceipt', params: [transactionHash] },
          { method: 'eth_getTransactionByHash', params: [transactionHash] },
        ],
        `batch:receipt-poll-${polls}`,
        60_000,
      );

      if (receipt) {
        if (
          receipt.transactionHash &&
          receipt.transactionHash.toLowerCase() !== transactionHash.toLowerCase()
        ) {
          throw new FlowError('Receipt transaction hash mismatch');
        }
        const status = receipt.status;
        if (!status || hexToBigInt(status) !== 1n) {
          throw new FlowError(
            `Transaction ${transactionHash} reverted (status ${status ?? 'missing'}); ` +
              `explorer: ${BSC_TESTNET.explorerTxUrl}${transactionHash}`,
          );
        }
        if (receipt.from && receipt.from.toLowerCase() !== from.toLowerCase()) {
          throw new FlowError(`Receipt from mismatch: ${receipt.from} != ${from}`);
        }
        if (!receipt.to || receipt.to.toLowerCase() !== contract.toLowerCase()) {
          throw new FlowError(`Receipt to mismatch: ${receipt.to ?? 'null'} != ${contract}`);
        }
        if (tx?.value) {
          const receiptValue = hexToBigInt(tx.value);
          if (receiptValue !== value) {
            throw new FlowError(
              `Transaction value mismatch: ${receiptValue} != ${value} (expected raw wei)`,
            );
          }
        }
        if (!hasVerifiedDepositLog(receipt.logs, contract, from, value)) {
          throw new FlowError(
            `Receipt for ${transactionHash} is missing a verified WBNB Deposit log`,
          );
        }

        blockNumber = parseReceiptHex(receipt.blockNumber, 'blockNumber');
        gasUsed = parseReceiptHex(receipt.gasUsed, 'gasUsed');
        effectiveGasPrice = receipt.effectiveGasPrice
          ? hexToBigInt(receipt.effectiveGasPrice)
          : gasPrice;
        fee = gasUsed * effectiveGasPrice;
        depositEventVerified = true;

        emit('receipt-poll', 'done', `Confirmed in block ${blockNumber.toString()}`);
        break;
      }

      emit(
        'receipt-poll',
        'info',
        tx
          ? `Transaction visible in mempool (poll ${polls}); waiting for block`
          : `Not mined yet (poll ${polls})`,
      );
    } catch (error) {
      if (error instanceof FlowError) {
        emit('receipt-poll', 'failed', error.message);
        throw error;
      }
      pollErrors += 1;
      lastError = error instanceof Error ? error.message : String(error);
      emit('receipt-poll', 'info', `Poll error (${pollErrors}): ${lastError}`);
    }

    if (Date.now() >= deadline) {
      throw new FlowError(
        `Timed out after ${receiptTimeoutMs}ms waiting for receipt of ${transactionHash} ` +
          `(broadcast=${broadcast}, polls=${polls}, pollErrors=${pollErrors}` +
          `${lastError ? `, lastError=${lastError}` : ''}). The transaction may still land; ` +
          `check ${BSC_TESTNET.explorerTxUrl}${transactionHash} before resending.`,
      );
    }
    const elapsed = Date.now() - pollStart;
    if (elapsed < pollIntervalMs) {
      await sleep(pollIntervalMs - elapsed);
    }
  }

  emit('post-tx-balance', 'started', 'Reading post-wrap WBNB balance over mixnet');
  let wbnbAfter: bigint;
  try {
    const wbnbAfterHex = await rpc.call<Hex>(
      'eth_call',
      [{ to: contract, data: balanceOfData }, 'latest'],
      'post-tx:wbnb-balance',
      60_000,
    );
    try {
      wbnbAfter = decodeFunctionResult({
        abi: erc20Abi,
        functionName: 'balanceOf',
        data: wbnbAfterHex,
      });
    } catch (error) {
      throw new FlowError('Failed to decode post-tx WBNB balanceOf result', { cause: error });
    }
    emit('post-tx-balance', 'done', `WBNB ${formatEther(wbnbAfter)}`);
  } catch (error) {
    emit('post-tx-balance', 'failed', error instanceof Error ? error.message : String(error));
    throw error;
  }

  const wbnbDelta = wbnbAfter - wbnbBefore;
  return {
    flowId,
    route: 'mixnet',
    chain: BSC_TESTNET.name,
    chainId: BSC_TESTNET.id,
    status: 'success',
    transactionHash,
    explorerUrl: `${BSC_TESTNET.explorerTxUrl}${transactionHash}`,
    blockNumber: blockNumber.toString(),
    from,
    contract,
    method: 'deposit()',
    value: {
      raw: value.toString(),
      formatted: formatEther(value),
      symbol: BSC_TESTNET.nativeSymbol,
    },
    wbnbBefore: {
      raw: wbnbBefore.toString(),
      formatted: formatEther(wbnbBefore),
      symbol: 'WBNB',
    },
    wbnbAfter: {
      raw: wbnbAfter.toString(),
      formatted: formatEther(wbnbAfter),
      symbol: 'WBNB',
    },
    wbnbDelta: {
      raw: wbnbDelta.toString(),
      formatted: formatEther(wbnbDelta),
      symbol: 'WBNB',
    },
    depositEventVerified,
    nonce,
    gasUsed: gasUsed.toString(),
    effectiveGasPriceWei: effectiveGasPrice.toString(),
    effectiveGasPriceGwei: formatGwei(effectiveGasPrice),
    fee: {
      raw: fee.toString(),
      formatted: formatEther(fee),
      symbol: BSC_TESTNET.nativeSymbol,
    },
    broadcast,
    polls,
    pollErrors,
    receiptTimeoutMs,
  };
}
