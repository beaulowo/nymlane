import type { Address, Hex } from 'viem';
import type { BalanceSyncResult } from '../bnb/flows/balance-sync.js';
import type { AgentQuoteResult } from '../bnb/flows/agent-quote.js';
import type { runTestnetBalance } from '../bnb/flows/testnet-balance.js';
import type { TransferReview, TestnetTransferResult } from '../bnb/flows/testnet-transfer.js';
import { runBrowserFlow, startBrowserRuntime, getBrowserEvidence, runBypassProbes, checkExitIp, type RunEvent } from './runtime.js';

export type { TransferReview, RunEvent };
export { runBrowserFlow, startBrowserRuntime, getBrowserEvidence, runBypassProbes, checkExitIp, EXIT_UNRESPONSIVE } from './runtime.js';
export { dashboardCsp } from './policy.js';

export function createBrowserNymlane(onEvent?: (event: RunEvent) => void) {
  async function run<T>(flow: Parameters<typeof runBrowserFlow>[0], input: Parameters<typeof runBrowserFlow>[1]) {
    let result: T | undefined;
    let error: string | undefined;
    await runBrowserFlow(flow, input, (event) => {
      if (event.type === 'result') result = event.result as T;
      if (event.type === 'error') error = event.message;
      onEvent?.(event);
    });
    if (error || !result) throw new Error(error || 'No mixnet response.');
    return result;
  }
  return {
    connect: startBrowserRuntime,
    getBalance: (address: Address) => run<BalanceSyncResult>('balance-sync', { address }),
    getTestnetBalance: (address: Address) =>
      run<Awaited<ReturnType<typeof runTestnetBalance>>>('testnet-balance', { address }),
    getQuote: (amount = '1') => run<AgentQuoteResult>('agent-quote', { amount }),
    sendTestnet: (transfer: {
      privateKey: Hex; to: Address; amountTbnb: string; confirm: (review: TransferReview) => Promise<boolean>;
    }) => run<TestnetTransferResult>('testnet-transfer', { transfer }),
    evidence: getBrowserEvidence,
    compareIp: checkExitIp,
    testGuard: runBypassProbes,
  };
}
