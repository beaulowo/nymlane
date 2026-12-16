import { Worker } from 'node:worker_threads';
import type { BalanceSyncInput, BalanceSyncResult } from '../bnb/flows/balance-sync.js';
import type { AgentQuoteInput, AgentQuoteResult } from '../bnb/flows/agent-quote.js';
import type { EgressEvent } from '../core/types.js';
import type { Reply, Request, Result } from './protocol.js';

export type { BalanceSyncInput, BalanceSyncResult, AgentQuoteInput, AgentQuoteResult, EgressEvent };

export interface NymlaneOptions {
  chain?: 'bsc';
  onEgress?: (event: EgressEvent) => void;
}

export interface NymlaneClient {
  getBalance(input: BalanceSyncInput): Promise<BalanceSyncResult>;
  getQuote(input?: AgentQuoteInput): Promise<AgentQuoteResult>;
  close(): Promise<void>;
}

export async function createNymlane(options: NymlaneOptions = {}): Promise<NymlaneClient> {
  if (options.chain !== undefined && options.chain !== 'bsc') throw new Error('Only bsc is supported');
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

  return {
    getBalance: ({ address }) => send({ method: 'balance', address }),
    getQuote: ({ amountBnb } = {}) => send({ method: 'quote', amountBnb }),
    close: () => close(),
  };
}
