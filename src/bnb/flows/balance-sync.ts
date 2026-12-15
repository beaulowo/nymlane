import {
  decodeFunctionResult,
  encodeFunctionData,
  erc20Abi,
  formatUnits,
  getAddress,
  hexToBigInt,
  isAddress,
  type Address,
  type Hex,
} from 'viem';
import { BSC_MAINNET, BSC_TOKENS } from '../chains.js';
import { BnbRpcClient } from '../rpc.js';
import { FlowError } from '../../core/errors.js';
import type { FlowContext } from '../../core/types.js';

export interface BalanceSyncInput {
  address: Address;
}

export interface TokenBalance {
  symbol: string;
  name: string;
  address: Address;
  decimals: number;
  raw: string;
  formatted: string;
}

export interface BalanceSyncResult {
  flowId: 'balance-sync';
  route: 'mixnet';
  chain: string;
  chainId: number;
  address: Address;
  blockNumber: string;
  native: {
    symbol: string;
    raw: string;
    formatted: string;
  };
  nonce: number;
  tokens: TokenBalance[];
}

export async function runBalanceSync(
  input: BalanceSyncInput,
  ctx: FlowContext,
): Promise<BalanceSyncResult> {
  const flowId = 'balance-sync';
  if (!isAddress(String(input.address).toLowerCase(), { strict: false })) {
    throw new FlowError(`Invalid BSC address: ${String(input.address).slice(0, 80)}`);
  }
  const address = getAddress(String(input.address).toLowerCase());
  const tokenList = [BSC_TOKENS.WBNB, BSC_TOKENS.USDT, BSC_TOKENS.CAKE];
  const rpc = new BnbRpcClient({
    transport: ctx.transport,
    chain: BSC_MAINNET,
    flowId,
  });

  ctx.progress?.({
    flowId,
    step: 'portfolio-batch',
    status: 'started',
    message: 'Batched balance + nonce read over mixnet',
  });

  try {
    const calls = [
      { method: 'eth_blockNumber', params: [] },
      { method: 'eth_getBalance', params: [address, 'latest'] },
      { method: 'eth_getTransactionCount', params: [address, 'latest'] },
      ...tokenList.map((token) => ({
        method: 'eth_call',
        params: [
          {
            to: token.address,
            data: encodeFunctionData({
              abi: erc20Abi,
              functionName: 'balanceOf',
              args: [address],
            }),
          },
          'latest',
        ],
      })),
    ];

    const results = await rpc.batch<Hex[]>(calls, 'batch:balances+nonce');
    const [blockHex, nativeHex, nonceHex, ...tokenResultHex] = results;
    if (!blockHex || !nativeHex || !nonceHex) {
      throw new FlowError('RPC batch returned incomplete results');
    }

    const nativeRaw = hexToBigInt(nativeHex);
    const tokens: TokenBalance[] = tokenList.map((token, index) => {
      const resultHex = tokenResultHex[index];
      if (!resultHex) throw new FlowError(`Missing token result for ${token.symbol}`);
      const raw = decodeFunctionResult({
        abi: erc20Abi,
        functionName: 'balanceOf',
        data: resultHex,
      });
      return {
        symbol: token.symbol,
        name: token.name,
        address: getAddress(token.address),
        decimals: token.decimals,
        raw: raw.toString(),
        formatted: formatUnits(raw, token.decimals),
      };
    });

    const result: BalanceSyncResult = {
      flowId,
      route: 'mixnet',
      chain: BSC_MAINNET.name,
      chainId: BSC_MAINNET.id,
      address,
      blockNumber: hexToBigInt(blockHex).toString(),
      native: {
        symbol: BSC_MAINNET.nativeSymbol,
        raw: nativeRaw.toString(),
        formatted: formatUnits(nativeRaw, 18),
      },
      nonce: Number(hexToBigInt(nonceHex)),
      tokens,
    };

    ctx.progress?.({
      flowId,
      step: 'portfolio-batch',
      status: 'done',
      message: `Block ${result.blockNumber}, nonce ${result.nonce}`,
    });
    return result;
  } catch (error) {
    ctx.progress?.({
      flowId,
      step: 'portfolio-batch',
      status: 'failed',
      message: error instanceof Error ? error.message : String(error),
    });
    throw error;
  }
}
