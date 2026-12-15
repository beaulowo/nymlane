import {
  decodeFunctionResult,
  encodeFunctionData,
  formatUnits,
  hexToBigInt,
  parseAbi,
  parseUnits,
  type Hex,
} from 'viem';
import { BSC_MAINNET, BSC_TOKENS, PANCAKE_V2_ROUTER } from '../chains.js';
import { BnbRpcClient } from '../rpc.js';
import { FlowError } from '../../core/errors.js';
import type { FlowContext } from '../../core/types.js';

const pancakeRouterAbi = parseAbi([
  'function getAmountsOut(uint256 amountIn, address[] path) view returns (uint256[] amounts)',
]);

export interface AgentQuoteInput {
  /** Amount of BNB to quote, as a decimal string. Defaults to "1". */
  amountBnb?: string;
}

export interface QuoteLeg {
  pair: string;
  path: readonly ['WBNB', 'USDT' | 'CAKE'];
  tokenOut: {
    symbol: string;
    address: `0x${string}`;
    decimals: number;
  };
  amountInRaw: string;
  amountInFormatted: string;
  amountOutRaw: string;
  amountOutFormatted: string;
}

export interface AgentQuoteResult {
  flowId: 'agent-quote';
  route: 'mixnet';
  chain: string;
  chainId: number;
  blockNumber: string;
  amountBnb: string;
  gasPriceWei: string;
  gasPriceGwei: string;
  quotes: QuoteLeg[];
  router: `0x${string}`;
}

export async function runAgentQuote(
  input: AgentQuoteInput,
  ctx: FlowContext,
): Promise<AgentQuoteResult> {
  const flowId = 'agent-quote';
  const amountBnb = input.amountBnb ?? '1';
  let amountIn: bigint;
  try {
    amountIn = parseUnits(amountBnb, 18);
  } catch {
    throw new FlowError(`Invalid BNB amount: ${amountBnb}`);
  }
  if (amountIn <= 0n) throw new FlowError('BNB amount must be greater than zero');

  const rpc = new BnbRpcClient({
    transport: ctx.transport,
    chain: BSC_MAINNET,
    flowId,
  });

  const legs = [
    { pair: 'BNB/USDT', path: ['WBNB', 'USDT'] as const, tokenOut: BSC_TOKENS.USDT },
    { pair: 'BNB/CAKE', path: ['WBNB', 'CAKE'] as const, tokenOut: BSC_TOKENS.CAKE },
  ];

  ctx.progress?.({
    flowId,
    step: 'quote-batch',
    status: 'started',
    message: 'Batched PancakeSwap V2 quotes + gas price over mixnet',
  });

  try {
    const calls = [
      { method: 'eth_blockNumber', params: [] },
      { method: 'eth_gasPrice', params: [] },
      ...legs.map((leg) => ({
        method: 'eth_call',
        params: [
          {
            to: PANCAKE_V2_ROUTER,
            data: encodeFunctionData({
              abi: pancakeRouterAbi,
              functionName: 'getAmountsOut',
              args: [
                amountIn,
                leg.path.map((symbol) => BSC_TOKENS[symbol].address),
              ],
            }),
          },
          'latest',
        ],
      })),
    ];

    const results = await rpc.batch<Hex[]>(calls, 'batch:pancake-quotes+gas');
    const [blockHex, gasPriceHex, ...quoteResultHex] = results;
    if (!blockHex || !gasPriceHex) {
      throw new FlowError('RPC batch returned incomplete results');
    }

    const gasPriceWei = hexToBigInt(gasPriceHex);
    const quotes: QuoteLeg[] = legs.map((leg, index) => {
      const resultHex = quoteResultHex[index];
      if (!resultHex) throw new FlowError(`Missing quote result for ${leg.pair}`);
      const amounts = decodeFunctionResult({
        abi: pancakeRouterAbi,
        functionName: 'getAmountsOut',
        data: resultHex,
      });
      const amountOut = amounts[amounts.length - 1];
      if (amountOut === undefined) throw new FlowError(`Empty quote for ${leg.pair}`);
      return {
        pair: leg.pair,
        path: leg.path,
        tokenOut: {
          symbol: leg.tokenOut.symbol,
          address: leg.tokenOut.address,
          decimals: leg.tokenOut.decimals,
        },
        amountInRaw: amountIn.toString(),
        amountInFormatted: formatUnits(amountIn, 18),
        amountOutRaw: amountOut.toString(),
        amountOutFormatted: formatUnits(amountOut, leg.tokenOut.decimals),
      };
    });

    const result: AgentQuoteResult = {
      flowId,
      route: 'mixnet',
      chain: BSC_MAINNET.name,
      chainId: BSC_MAINNET.id,
      blockNumber: hexToBigInt(blockHex).toString(),
      amountBnb,
      gasPriceWei: gasPriceWei.toString(),
      gasPriceGwei: formatUnits(gasPriceWei, 9),
      quotes,
      router: PANCAKE_V2_ROUTER,
    };

    ctx.progress?.({
      flowId,
      step: 'quote-batch',
      status: 'done',
      message: `Block ${result.blockNumber}, gas ${result.gasPriceGwei} gwei`,
    });
    return result;
  } catch (error) {
    ctx.progress?.({
      flowId,
      step: 'quote-batch',
      status: 'failed',
      message: error instanceof Error ? error.message : String(error),
    });
    throw error;
  }
}
