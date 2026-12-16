/**
 * OHTTP gateway for fast testnet balances. Decrypts relayed requests and reads the balance
 * through a persistent, prewarmed Nym mixnet tunnel only. There is no direct fallback: while
 * the tunnel is cold or stalled, requests get 503.
 *
 * Env: PORT (default 8788), KEY_FILE (optional; created if absent, public config written to
 * KEY_FILE.public; without it the key is ephemeral and the public config is printed).
 */
import { BSC_TESTNET } from '../src/bnb/chains.js';
import { BnbRpcClient } from '../src/bnb/rpc.js';
import { runTestnetBalance } from '../src/bnb/flows/testnet-balance.js';
import { ShieldedRuntime } from '../src/core/runtime.js';
import { createGatewayHandler, readOnlyTestnetTransport } from '../src/fast/gateway.js';
import { loadOrCreateGatewayKey } from '../src/fast/keys.js';
import { serveFetchHandler } from '../src/fast/node-http.js';

const PORT = Number(process.env.PORT ?? 8788);
const KEEPALIVE_MS = 45_000;
const MAX_KEEPALIVE_FAILURES = 3;

const { keyConfig, publicConfig } = await loadOrCreateGatewayKey(process.env.KEY_FILE || undefined);
console.log(process.env.KEY_FILE ? `[gateway] public config written to ${process.env.KEY_FILE}.public` : `[gateway] ephemeral public config: ${publicConfig}`);

const runtime = new ShieldedRuntime({
  onEgress: () => { if (runtime.events.length > 100) runtime.events.shift(); },
});
const transport = readOnlyTestnetTransport(runtime.transport);
const keepaliveRpc = new BnbRpcClient({ transport, chain: BSC_TESTNET, flowId: 'fast-keepalive', timeoutMs: 20_000 });
let ready = false;
let failures = 0;

const server = serveFetchHandler(
  createGatewayHandler({
    keyConfig,
    isReady: () => ready,
    readBalance: async (address) => {
      const result = await runTestnetBalance(address, { transport });
      runtime.assertClean();
      return result;
    },
  }),
  PORT,
);
console.log(`[gateway] listening on :${PORT}/ohttp; warming the mixnet tunnel`);

/** Chain-id only: keeps the tunnel warm without touching any address. */
async function keepalive(): Promise<boolean> {
  try {
    const [chain] = await keepaliveRpc.batch<[string]>([{ method: 'eth_chainId' }], 'keepalive');
    if (BigInt(chain) !== 97n) throw new Error('Unexpected network.');
    runtime.assertClean();
    failures = 0;
    return true;
  } catch {
    failures++;
    return false;
  }
}

async function shutdown(code: number): Promise<never> {
  ready = false;
  server.close();
  await runtime.close().catch(() => {});
  process.exit(code);
}

try {
  await runtime.start();
} catch {
  console.error('[gateway] tunnel setup failed; exiting for the supervisor to restart');
  await shutdown(75);
}
// The first request after setup often stalls, so open only after one probe crosses end to end.
while (!(await keepalive())) {
  if (failures >= MAX_KEEPALIVE_FAILURES) {
    console.error('[gateway] warm-up probes failed; exiting');
    await shutdown(75);
  }
}
ready = true;
console.log('[gateway] ready');
process.send?.('ready');

// Mix-fetch allows one tunnel per process, so a stalled tunnel means exit and restart.
setInterval(async () => {
  ready = await keepalive();
  if (ready) return;
  console.error(`[gateway] keepalive failed (${failures}/${MAX_KEEPALIVE_FAILURES})`);
  if (failures >= MAX_KEEPALIVE_FAILURES) await shutdown(75);
}, KEEPALIVE_MS);

process.on('SIGTERM', () => void shutdown(0));
process.on('SIGINT', () => void shutdown(0));
