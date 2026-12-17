import type { ChainKey } from '../bnb/chains.js';
import type { BalanceSyncInput, BalanceSyncResult } from '../bnb/flows/balance-sync.js';
import type { AgentQuoteInput, AgentQuoteResult } from '../bnb/flows/agent-quote.js';
import type { OpbnbSyncInput, OpbnbSyncResult } from '../bnb/flows/opbnb-sync.js';
import type { EgressEvent } from '../core/types.js';

export type { ChainKey };

export const ALLOWED_SDK_RPC_METHODS = [
  'eth_chainId',
  'eth_blockNumber',
  'eth_getBalance',
  'eth_getTransactionCount',
  'eth_gasPrice',
  'eth_call',
  'eth_estimateGas',
  'eth_getCode',
  'eth_getStorageAt',
  'eth_getLogs',
  'eth_getBlockByNumber',
  'eth_getTransactionReceipt',
  'eth_getTransactionByHash',
  'eth_sendRawTransaction',
] as const;

export type AllowedSdkRpcMethod = (typeof ALLOWED_SDK_RPC_METHODS)[number];

const ALLOWED_SDK_RPC_METHOD_SET: ReadonlySet<string> = new Set(ALLOWED_SDK_RPC_METHODS);

export function assertAllowedSdkRpcMethod(
  method: string,
): asserts method is AllowedSdkRpcMethod {
  if (typeof method !== 'string' || !ALLOWED_SDK_RPC_METHOD_SET.has(method)) {
    throw new Error(`Disallowed RPC method: ${String(method)}`);
  }
}

export interface RpcCallRequest {
  chain: ChainKey;
  method: string;
  params?: readonly unknown[];
}

export type Request =
  | { method: 'start' }
  | ({ method: 'balance' } & BalanceSyncInput)
  | ({ method: 'quote' } & AgentQuoteInput)
  | ({ method: 'opbnb' } & OpbnbSyncInput)
  | { method: 'rpc'; request: RpcCallRequest };

export type Result = BalanceSyncResult | AgentQuoteResult | OpbnbSyncResult | unknown;

export type Reply =
  | { event: EgressEvent }
  | { id: number; result: Result }
  | { id: number; error: string };
