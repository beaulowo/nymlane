import type { BalanceSyncInput, BalanceSyncResult } from '../bnb/flows/balance-sync.js';
import type { AgentQuoteInput, AgentQuoteResult } from '../bnb/flows/agent-quote.js';
import type { EgressEvent } from '../core/types.js';

export type Request =
  | { method: 'start' }
  | ({ method: 'balance' } & BalanceSyncInput)
  | ({ method: 'quote' } & AgentQuoteInput);

export type Result = BalanceSyncResult | AgentQuoteResult | void;

export type Reply =
  | { event: EgressEvent }
  | { id: number; result: Result }
  | { id: number; error: string };
