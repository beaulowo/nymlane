import { Worker } from 'node:worker_threads';
import type { CustomTransport } from 'viem';
import { CHAINS_BY_KEY, type ChainKey } from '../bnb/chains.js';
import type { BalanceSyncInput, BalanceSyncResult } from '../bnb/flows/balance-sync.js';
import type { AgentQuoteInput, AgentQuoteResult } from '../bnb/flows/agent-quote.js';
import type { OpbnbSyncInput, OpbnbSyncResult } from '../bnb/flows/opbnb-sync.js';
import type { EgressEvent } from '../core/types.js';
import {
  ALLOWED_SDK_RPC_METHODS,
  assertAllowedSdkRpcMethod,
  type AllowedSdkRpcMethod,
  type Reply,
  type Request,
  type Result,
  type RpcCallRequest,
} from './protocol.js';
import {
  createNymlaneViemTransport,
  type NymlaneViemTransportOptions,
} from './viem-transport.js';

export { ALLOWED_SDK_RPC_METHODS, assertAllowedSdkRpcMethod, createNymlaneViemTransport };
export type {
  AllowedSdkRpcMethod,
  BalanceSyncInput,
  BalanceSyncResult,
  AgentQuoteInput,
  AgentQuoteResult,
  OpbnbSyncInput,
  OpbnbSyncResult,
  EgressEvent,
  ChainKey,
  RpcCallRequest,
  NymlaneViemTransportOptions,
};

export interface NymlaneOptions {
  chain?: 'bsc' | 'opbnb';
  onEgress?: (event: EgressEvent) => void;
}

export interface NymlaneRpcRequest {
  chain?: ChainKey;
  method: string;
  params?: readonly unknown[];
}

export interface NymlaneClient {
  getBalance(input: BalanceSyncInput): Promise<BalanceSyncResult>;
  getOpbnbBalance(input: OpbnbSyncInput): Promise<OpbnbSyncResult>;
  getQuote(input?: AgentQuoteInput): Promise<AgentQuoteResult>;
  request<T = unknown>(input: NymlaneRpcRequest): Promise<T>;
  viemTransport(chain?: ChainKey): CustomTransport;
  close(): Promise<void>;
}

export async function createNymlane(options: NymlaneOptions = {}): Promise<NymlaneClient> {
  if (options.chain !== undefined && options.chain !== 'bsc' && options.chain !== 'opbnb') {
    throw new Error('Only bsc / opbnb are supported');
  }
  const defaultChain: ChainKey = options.chain ?? 'bsc';

  // Keep the runtime's network hooks and Nym singleton out of the host application.
  const worker = new Worker(new URL('./worker.js', import.meta.url), { execArgv: [] });
  const pending = new Map<number, { resolve: (value: Result) => void; reject: (error: Error) => void }>();
  let nextId = 0;
  let closing: Promise<void> | undefined;

  function close(error = new Error('Nymlane client closed')): Promise<void> {
    if (!closing) {
      closing = worker.terminate().then(() => {});
      for (const call of pending.values()) call.reject(error);
      pending.clear();
    }
    return closing;
  }

  worker.on('error', (error) => void close(error));
  worker.on('exit', (code) => void close(new Error(`Nymlane worker exited (${code})`)));
  worker.on('message', (reply: Reply) => {
    if (closing) return;
    if ('event' in reply) {
      try { options.onEgress?.(reply.event); } catch { /* Diagnostics are optional. */ }
      return;
    }
    const call = pending.get(reply.id);
    pending.delete(reply.id);
    if ('error' in reply) call?.reject(new Error(reply.error));
    else call?.resolve(reply.result);
  });

  function send(request: { method: 'start' }): Promise<void>;
  function send(request: { method: 'balance' } & BalanceSyncInput): Promise<BalanceSyncResult>;
  function send(request: { method: 'quote' } & AgentQuoteInput): Promise<AgentQuoteResult>;
  function send(request: { method: 'opbnb' } & OpbnbSyncInput): Promise<OpbnbSyncResult>;
  function send(request: { method: 'rpc'; request: RpcCallRequest }): Promise<unknown>;
  function send(request: Request): Promise<Result> {
    if (closing) return Promise.reject(new Error('Nymlane client closed'));
    const id = nextId++;
    return new Promise((resolve, reject) => {
      worker.postMessage({ id, ...request });
      pending.set(id, { resolve, reject });
    });
  }

  const timeout = setTimeout(() => void close(new Error('Nymlane startup timed out')), 120_000);
  try {
    await send({ method: 'start' });
  } catch (error) {
    await close();
    throw error;
  } finally {
    clearTimeout(timeout);
  }

  const client: NymlaneClient = {
    getBalance: ({ address }) => send({ method: 'balance', address }),
    getOpbnbBalance: ({ address }) => send({ method: 'opbnb', address }),
    getQuote: ({ amountBnb, includeSpotApi } = {}) =>
      send({
        method: 'quote',
        amountBnb,
        ...(includeSpotApi !== undefined ? { includeSpotApi } : {}),
      }),
    request: async <T = unknown>(input: NymlaneRpcRequest): Promise<T> => {
      const targetChain = input.chain ?? defaultChain;
      if (!Object.prototype.hasOwnProperty.call(CHAINS_BY_KEY, targetChain)) {
        throw new Error(`Unsupported RPC chain: ${String(targetChain)}`);
      }
      assertAllowedSdkRpcMethod(input.method);
      if (input.params !== undefined && !Array.isArray(input.params)) {
        throw new Error(`RPC method ${input.method} requires array params`);
      }
      return send({
        method: 'rpc',
        request: {
          chain: targetChain,
          method: input.method,
          ...(input.params !== undefined ? { params: input.params } : {}),
        },
      }) as Promise<T>;
    },
    viemTransport: (chain?: ChainKey) =>
      createNymlaneViemTransport(client, { chain: chain ?? defaultChain }),
    close: () => close(),
  };

  return client;
}
