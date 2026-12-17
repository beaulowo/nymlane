import { custom, type Address } from 'viem';
import type { createBrowserNymlane, RunEvent } from './sdk.js';
import { walletRoute } from './wallet-route.js';

declare const NYMLANE_FAST: { relay: string; publicConfig: string } | null;
export const fastConfig = typeof NYMLANE_FAST === 'undefined' ? null : NYMLANE_FAST;
type Client = ReturnType<typeof createBrowserNymlane>;
const PREWARM_FRESH_MS = 8 * 60_000;
const PREWARM_RETRY_MS = 60_000;

// Only testnet reads may use OHTTP. Never send a key, signed transaction or
// arbitrary JSON-RPC command to the gateway. Other actions open their own route.
export function balanceRoute(onEvent: (event: RunEvent) => void, history: object[]) {
  const local = walletRoute(onEvent, history);
  if (!fastConfig) return local;
  const { relay, publicConfig } = fastConfig;
  const host = new URL(relay).hostname;
  let browser: Client | undefined;
  let usedRelay = false;
  let retryLocalUntil = 0;
  let usedAt = 0;
  let warming: Promise<unknown> | undefined;
  let warmFailedAt = -Infinity;
  const direct = async () => {
    usedAt = Date.now();
    return browser ??= await local.connect();
  };
  // Sends still open the local Nym route, and a cold one costs 10+ s before the
  // review. Open it in the background alongside relay reads so it is ready. No
  // address or RPC goes through it here. The runtime keeps it alive for 10 min
  // after use, so an older idle route is replaced before it can go silent.
  function prewarm() {
    if (warming || Date.now() - warmFailedAt < PREWARM_RETRY_MS) return;
    if (browser && Date.now() - usedAt < PREWARM_FRESH_MS) return;
    if (browser) reset();
    warming = direct().catch(() => { browser = undefined; warmFailedAt = Date.now(); }).finally(() => { warming = undefined; });
  }
  function reset() {
    browser = undefined;
    local.reset();
  }
  const client: Client = {
    connect: async options => (await direct()).connect(options),
    getBalance: async address => (await direct()).getBalance(address),
    getQuote: async amount => (await direct()).getQuote(amount),
    compareIp: async () => (await direct()).compareIp(),
    testGuard: async () => (await direct()).testGuard(),
    sendTestnet: async transfer => (await direct()).sendTestnet(transfer),
    getOpbnbBalance: async address => (await direct()).getOpbnbBalance(address),
    request: async <T,>(args: Parameters<Client['request']>[0]) => (await direct()).request<T>(args),
    viemTransport: (chain = 'bsc') => custom({
      request: async ({ method, params }) => (await direct()).request({ chain, method, params }),
    }, { key: 'nymlane-browser-' + chain, name: 'Nymlane Browser Mixnet (' + chain + ')', retryCount: 0 }),
    evidence() {
      const info = browser?.evidence() ?? {
        ready: false, gatewayHost: null, directHosts: [], tunnelHosts: [],
        workerConnections: [], pinnedGatewayCount: 0, workerBlocked: [], cspViolations: [], blockedAttempts: [],
      };
      if (usedRelay) info.directHosts = [...new Set([...info.directHosts, host])];
      return info;
    },
    async getTestnetBalance(address: Address) {
      if (Date.now() < retryLocalUntil) return (await direct()).getTestnetBalance(address);
      prewarm();
      const start = performance.now();
      const startedAt = new Date().toISOString();
      let ok = false;
      try {
        const { readFastBalance } = await import('../fast/client.js');
        const data = await readFastBalance(address, relay, publicConfig);
        if (data.chainId !== 97 || data.address !== address || BigInt(data.blockNumber) <= 0n) {
          throw new Error('Unexpected balance response.');
        }
        usedRelay = ok = true;
        return data;
      } catch {
        // Recover with the existing local Nym wallet, never a direct RPC.
        retryLocalUntil = Date.now() + 60_000;
        throw new Error('Mixnet request failed through relay.');
      } finally {
        const durationMs = Math.round(performance.now() - start);
        history.push({ via: 'ohttp', host, durationMs, ok });
        onEvent({ type: 'egress', event: { flowId: 'testnet-balance', step: 'ohttp', route: 'clearnet',
          method: 'POST', host, startedAt, durationMs, status: ok ? 200 : null, ok } });
      }
    },
  };
  return {
    connect: async () => client,
    reset,
  };
}
