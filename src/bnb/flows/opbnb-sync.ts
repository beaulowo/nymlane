import {
  decodeFunctionResult,
  encodeFunctionData,
  erc20Abi,
  formatUnits,
  getAddress,
  hexToBigInt,
  isAddress,
  multicall3Abi,
  type Address,
  type Hex,
} from 'viem';
import { MULTICALL3_ADDRESS, OPBNB_MAINNET, OPBNB_WBNB } from '../chains.js';
import { BnbRpcClient } from '../rpc.js';
import { FlowError } from '../../core/errors.js';
import type { FlowContext } from '../../core/types.js';

export interface OpbnbSyncInput {
  address: Address;
}

export interface OpbnbSyncResult {
  flowId: 'opbnb-sync';
  route: 'mixnet';
  chain: string;
  chainId: 204;
  address: Address;
  blockNumber: string;
  gasPriceWei: string;
  gasPriceGwei: string;
  native: {
    symbol: string;
    raw: string;
    formatted: string;
  };
  wbnb: {
    symbol: 'WBNB';
    address: Address;
    raw: string;
    formatted: string;
  };
  multicall3: Address;
  multicall3Verified: boolean;
}

export async function runOpbnbSync(
  input: OpbnbSyncInput,
  ctx: FlowContext,
): Promise<OpbnbSyncResult> {
  const flowId = 'opbnb-sync';
  if (!isAddress(String(input.address).toLowerCase(), { strict: false })) {
    throw new FlowError(`Invalid opBNB address: ${String(input.address).slice(0, 80)}`);
  }
  const address = getAddress(String(input.address).toLowerCase());
  const multicall3 = getAddress(MULTICALL3_ADDRESS);
  const wbnbAddress = getAddress(OPBNB_WBNB);

  const rpc = new BnbRpcClient({
    transport: ctx.transport,
    chain: OPBNB_MAINNET,
    flowId,
  });

  ctx.progress?.({
    flowId,
    step: 'opbnb-multicall',
    status: 'started',
    message: 'Batched opBNB chain check + Multicall3 balances over mixnet',
  });

  try {
    const aggregate3Data = encodeFunctionData({
      abi: multicall3Abi,
      functionName: 'aggregate3',
      args: [
        [
          {
            target: multicall3,
            allowFailure: false,
            callData: encodeFunctionData({
              abi: multicall3Abi,
              functionName: 'getEthBalance',
              args: [address],
            }),
          },
          {
            target: wbnbAddress,
            allowFailure: false,
            callData: encodeFunctionData({
              abi: erc20Abi,
              functionName: 'balanceOf',
              args: [address],
            }),
          },
        ],
      ],
    });

    const results = await rpc.batch<Hex[]>(
      [
        { method: 'eth_chainId', params: [] },
        { method: 'eth_blockNumber', params: [] },
        { method: 'eth_gasPrice', params: [] },
        {
          method: 'eth_call',
          params: [{ to: multicall3, data: aggregate3Data }, 'latest'],
        },
      ],
      'batch:opbnb-multicall3',
    );

    const [chainHex, blockHex, gasPriceHex, multicallHex] = results;
    if (!chainHex || !blockHex || !gasPriceHex || !multicallHex) {
      throw new FlowError('opBNB RPC batch returned incomplete results');
    }

    const chainId = hexToBigInt(chainHex);
    if (chainId !== BigInt(OPBNB_MAINNET.id)) {
      throw new FlowError(
        `Refusing opBNB sync: RPC chain id ${chainId} does not match opBNB Mainnet (${OPBNB_MAINNET.id})`,
      );
    }

    let decoded: readonly { success: boolean; returnData: Hex }[];
    try {
      decoded = decodeFunctionResult({
        abi: multicall3Abi,
        functionName: 'aggregate3',
        data: multicallHex,
      });
    } catch (error) {
      throw new FlowError('Failed to decode Multicall3 aggregate3 result', { cause: error });
    }

    const nativeSubcall = decoded[0];
    const wbnbSubcall = decoded[1];
    if (decoded.length !== 2 || !nativeSubcall || !wbnbSubcall) {
      throw new FlowError(`Unexpected Multicall3 result count: ${decoded.length}`);
    }
    if (!nativeSubcall.success || !wbnbSubcall.success) {
      throw new FlowError('Multicall3 subcall reported failure');
    }

    let nativeRaw: bigint;
    let wbnbRaw: bigint;
    try {
      nativeRaw = decodeFunctionResult({
        abi: multicall3Abi,
        functionName: 'getEthBalance',
        data: nativeSubcall.returnData,
      });
      wbnbRaw = decodeFunctionResult({
        abi: erc20Abi,
        functionName: 'balanceOf',
        data: wbnbSubcall.returnData,
      });
    } catch (error) {
      throw new FlowError('Failed to decode Multicall3 balance subcall data', { cause: error });
    }

    const gasPriceWei = hexToBigInt(gasPriceHex);
    const result: OpbnbSyncResult = {
      flowId,
      route: 'mixnet',
      chain: OPBNB_MAINNET.name,
      chainId: 204,
      address,
      blockNumber: hexToBigInt(blockHex).toString(),
      gasPriceWei: gasPriceWei.toString(),
      gasPriceGwei: formatUnits(gasPriceWei, 9),
      native: {
        symbol: OPBNB_MAINNET.nativeSymbol,
        raw: nativeRaw.toString(),
        formatted: formatUnits(nativeRaw, 18),
      },
      wbnb: {
        symbol: 'WBNB',
        address: wbnbAddress,
        raw: wbnbRaw.toString(),
        formatted: formatUnits(wbnbRaw, 18),
      },
      multicall3,
      multicall3Verified: true,
    };

    ctx.progress?.({
      flowId,
      step: 'opbnb-multicall',
      status: 'done',
      message: `Block ${result.blockNumber}, gas ${result.gasPriceGwei} gwei`,
    });
    return result;
  } catch (error) {
    ctx.progress?.({
      flowId,
      step: 'opbnb-multicall',
      status: 'failed',
      message: error instanceof Error ? error.message : String(error),
    });
    throw error;
  }
}
