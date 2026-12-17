import { custom, type Address, type Hex } from 'viem';
import type { ChainKey } from '../bnb/chains.js';
import type { BalanceSyncResult } from '../bnb/flows/balance-sync.js';
import type { AgentQuoteResult } from '../bnb/flows/agent-quote.js';
import type { OpbnbSyncResult } from '../bnb/flows/opbnb-sync.js';
import type { runTestnetBalance } from '../bnb/flows/testnet-balance.js';
import type { TransferReview, TestnetTransferResult } from '../bnb/flows/testnet-transfer.js';
import { assertAllowedSdkRpcMethod } from '../sdk/protocol.js';
import {
  runBrowserFlow, startBrowserRuntime, getBrowserEvidence, runBypassProbes, checkExitIp, requestBrowserRpc, type RunEvent,
} from './runtime.js';

export type { TransferReview, RunEvent };
export {
  runBrowserFlow, startBrowserRuntime, getBrowserEvidence, runBypassProbes, checkExitIp, requestBrowserRpc, EXIT_UNRESPONSIVE,
} from './runtime.js';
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
    getOpbnbBalance: (address: Address) => run<OpbnbSyncResult>('opbnb-sync', { address }),
    /** One allowlisted JSON-RPC call through the mixnet; no retry, no clearnet fallback. */
    request: requestBrowserRpc,
    /** viem transport over the same route, e.g. createPublicClient({ chain: bsc, transport: viemTransport() }). */
    viemTransport: (chain: ChainKey = 'bsc') => custom({
      request: ({ method, params }) => {
        assertAllowedSdkRpcMethod(method);
        return requestBrowserRpc({ chain, method, params: params as readonly unknown[] | undefined });
      },
    }, { key: 'nymlane-browser-' + chain, name: 'Nymlane Browser Mixnet (' + chain + ')', retryCount: 0 }),
    sendTestnet: (transfer: {
      privateKey: Hex; to: Address; amountTbnb: string; confirm: (review: TransferReview) => Promise<boolean>;
    }) => run<TestnetTransferResult>('testnet-transfer', { transfer }),
    evidence: getBrowserEvidence,
    compareIp: checkExitIp,
    testGuard: runBypassProbes,
  };
}
