/**
 * Browser build of Nymlane. The visitor's browser runs the Nym client (smolmix-wasm in a
 * Web Worker) and the same BNB flows the server runs, so the BNB RPC provider sees a Nym
 * exit instead of the visitor.
 *
 * Layers, from hardest to softest:
 *   1. The server's Content-Security-Policy: no HTTPS to any BNB host from page or worker.
 *   2. After setup the page narrows its own connect-src to 'self'.
 *   3. A page guard that refuses cross-origin fetch, XHR, WebSocket, EventSource, sendBeacon.
 *   4. A shim inside the worker that records every connection it opens, refuses HTTP(S)
 *      outside the Nym API and refuses WebSockets to anything but a registered Nym entry
 *      gateway.
 */
import { getTunnelState, mixFetch } from '@nymproject/mix-fetch';
import { runAgentQuote } from '../bnb/flows/agent-quote.js';
import { runBalanceSync } from '../bnb/flows/balance-sync.js';
import { runOpbnbSync } from '../bnb/flows/opbnb-sync.js';
import { runTestnetBalance } from '../bnb/flows/testnet-balance.js';
import { runTestnetTransfer, type TestnetTransferInput } from '../bnb/flows/testnet-transfer.js';
import { isAddress, zeroAddress } from 'viem';
import { BSC_MAINNET, BSC_TESTNET, CHAINS_BY_KEY, type ChainKey } from '../bnb/chains.js';
import { validateAmount } from '../bnb/inputs.js';
import { BnbRpcClient } from '../bnb/rpc.js';
import { MixTransport } from '../core/mix-transport.js';
import type { NymExitNodeMatch } from '../core/nym-directory.js';
import type { EgressEvent, FlowProgressEvent } from '../core/types.js';
import { assertAllowedSdkRpcMethod } from '../sdk/protocol.js';
import { installPageGuard, tightenPagePolicy, type PageGuard } from './page-guard.js';
import { PAGE_LOCKDOWN_CSP } from './policy.js';
import { workerShimSource, type WorkerEgressRecord } from './worker-shim.js';

type Phase = 'connecting' | 'ready' | 'failed';

export interface RunSummary {
  requests: number;
  mixnetMs: number;
  totalMs: number;
  newViolations: number;
  newBlockedAttempts: number;
}

export type RunEvent =
  | { type: 'accepted'; flow: string; at: string }
  | { type: 'progress'; event: FlowProgressEvent }
  | { type: 'egress'; event: Omit<EgressEvent, 'url'> }
  | { type: 'result'; result: unknown; summary: RunSummary }
  | { type: 'error'; message: string; summary: RunSummary };

export interface CspViolation {
  blockedURI: string;
  directive: string;
  at: string;
}

export interface ProbeResult {
  api: string;
  target: string;
  /** True only when both the guard and the browser CSP refused on their own. */
  blocked: boolean;
  guard: boolean;
  csp: boolean;
  detail: string;
}

const PROBE_HTTPS = BSC_MAINNET.rpcUrl;
const EXIT_CHECK_MS = 25_000;
/** Shown to the visitor and matched by the dashboard to reconnect through a new route. */
export const EXIT_UNRESPONSIVE = 'The Nym exit on this route is not responding.';
const PROBE_WSS = 'wss://bsc-rpc.publicnode.com';
/** Not a Nym node, on the gateway port: only the worker's gateway allowlist stops it there. */
const PROBE_TROJAN_WSS = 'wss://evil-gateway.example:9001';
// An idle tunnel stalls after 2-3 minutes (measured on the server), so it is kept warm
// for a while after each use. The WASM cannot reconnect without a page reload.
const KEEPALIVE_MS = 30_000;
const KEEPALIVE_WINDOW_MS = 10 * 60_000;
const IPR_ATTEMPT_MS = 8_000;
const IPR_MAX_ATTEMPTS = 4;

const channelName = `nymlane-egress-${crypto.randomUUID()}`;
const workerRecords: WorkerEgressRecord[] = [];
const cspViolations: CspViolation[] = [];
const refusedHosts = new Set<string>();
let pinnedGatewayCount = 0;
let guard: PageGuard | null = null;
let transport: MixTransport | null = null;
let starting: Promise<{ setupMs: number; gatewayHost: string | null }> | null = null;
let ready = false;
let busy = false;
let lastUseAt = 0;
let keepaliveTimer: ReturnType<typeof setInterval> | null = null;

function ensureGuard(): PageGuard {
  if (guard) return guard;
  new BroadcastChannel(channelName).onmessage = (ev: MessageEvent<WorkerEgressRecord>) => {
    // The directory record reports the gateway allowlist; its fetch is recorded on its own.
    if (ev.data.api === 'worker.directory') {
      pinnedGatewayCount = ev.data.pinnedHosts ?? 0;
      return;
    }
    workerRecords.push(ev.data);
  };
  document.addEventListener('securitypolicyviolation', (ev) => {
    // Anything the CSP refused never left the browser, whatever the directive (the CDN's
    // injected analytics script is one), so it is excluded from the contacted hosts.
    const refusedHost = hostOfUrl(ev.blockedURI);
    if (refusedHost) refusedHosts.add(refusedHost);
    // Only refused connections count as egress attempts; an injected style or script is not.
    if (ev.effectiveDirective !== 'connect-src') return;
    cspViolations.push({
      blockedURI: ev.blockedURI,
      directive: ev.effectiveDirective,
      at: new Date().toISOString(),
    });
  });
  // The CDN's analytics script is refused while the page loads, before this module exists,
  // so the buffered Reporting API supplies those earlier refusals.
  try {
    new ReportingObserver(
      (reports) => {
        for (const r of reports) {
          const h = hostOfUrl((r.body as { blockedURL?: string } | null)?.blockedURL ?? '');
          if (h) refusedHosts.add(h);
        }
      },
      { types: ['csp-violation'], buffered: true },
    ).observe();
  } catch {
    // Older browsers: refusals after this point are still caught by the event listener.
  }
  guard = installPageGuard();
  return guard;
}

/**
 * mix-tunnel builds its worker from a JavaScript Blob. The next such Blob gets the shim
 * prepended, so the shim runs before any of the worker's own code.
 */
function armWorkerShim(): () => void {
  if (location.protocol === 'chrome-extension:') {
    Object.assign(globalThis, { nymlaneChannel: channelName });
    return () => {};
  }
  const native = URL.createObjectURL;
  let done = false;
  URL.createObjectURL = (obj: Blob | MediaSource) => {
    if (!done && obj instanceof Blob && obj.type === 'application/javascript') {
      done = true;
      return native.call(URL, new Blob([workerShimSource(channelName, { prefetch: true, pinGateways: true }), obj], { type: obj.type }));
    }
    return native.call(URL, obj);
  };
  return () => {
    URL.createObjectURL = native;
  };
}

const STORE_PREFIX = 'wasm-client-storage-';
const CLIENT_PREFIX = 'nymlane-';
/** Store and lock of clients from before per-route client IDs. */
const LEGACY_STORE = 'wasm-client-storage-smolmix-wasm';
const LEGACY_LOCK = 'nymlane-client-store';

/**
 * Every route runs a new Nym client under its own ID, so its keys and gateway registration
 * live in their own IndexedDB store. Routes racing in other frames or tabs therefore never
 * share or delete each other's store (reusing a stored client made its first requests time
 * out). The route holds a lock named after its ID for its lifetime.
 */
async function claimClientId(): Promise<string> {
  const clientId = CLIENT_PREFIX + crypto.randomUUID();
  try {
    await new Promise<void>((resolve) => {
      void navigator.locks.request(clientId, (lock) => {
        resolve();
        return lock ? new Promise<void>(() => {}) : undefined;
      }).catch(() => resolve());
    });
  } catch {
    // Without Web Locks the store is still unique; it is only never swept.
  }
  return clientId;
}

/** Deletes stores whose route is gone. Runs in the background; setup never waits for it. */
async function sweepClientStores(): Promise<void> {
  const free = (name: string) =>
    new Promise<boolean>((resolve) => {
      void navigator.locks.request(name, { ifAvailable: true }, (lock) => resolve(lock !== null)).catch(() => resolve(false));
    });
  const drop = (name: string) =>
    new Promise<void>((resolve) => {
      const req = indexedDB.deleteDatabase(name);
      req.onsuccess = req.onerror = req.onblocked = () => resolve();
    });
  try {
    for (const { name } of await indexedDB.databases()) {
      if (!name) continue;
      if (name.startsWith(STORE_PREFIX + CLIENT_PREFIX)) {
        if (await free(name.slice(STORE_PREFIX.length))) await drop(name);
      } else if (name === LEGACY_STORE && (await free(LEGACY_LOCK))) {
        await drop(name);
      }
    }
  } catch {
    // Leftover stores only cost disk space.
  }
}

function gatewayHost(): string | null {
  return workerRecords.find((r) => r.api === 'worker.WebSocket' && r.allowed)?.host ?? null;
}

export function startBrowserRuntime(opts: { onPhase?: (phase: Phase, detail?: string) => void; verifyWithBalance?: boolean } = {}) {
  const phase = (p: Phase, detail?: string) => {
    try {
      opts.onPhase?.(p, detail);
    } catch {
      // UI hooks cannot affect routing.
    }
  };
  if (starting) {
    void starting.then(
      () => phase('ready'),
      (e) => phase('failed', String(e)),
    );
    return starting;
  }
  ensureGuard();
  phase('connecting');
  starting = (async () => {
    const restore = armWorkerShim();
    const clientId = await claimClientId();
    void sweepClientStores();
    const t = new MixTransport({
      defaultTimeoutMs: 60_000,
      // A healthy IPR answered in 0.9-3.7 s (Node and Chrome cold setups); a silent one held
      // setup for 22 s before the client rotated. The client still picks every IPR itself.
      setup: { clientId, iprAttemptTimeoutMs: IPR_ATTEMPT_MS, iprMaxAttempts: IPR_MAX_ATTEMPTS },
    });
    const t0 = performance.now();
    try {
      await t.start();
      // The wallet's first balance batch already verifies chain ID and exit reachability.
      // Standalone SDK and dashboard callers retain the independent readiness probe.
      if (!opts.verifyWithBalance) {
        await mixFetch(BSC_MAINNET.rpcUrl, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'eth_chainId', params: [] }),
          signal: AbortSignal.timeout(EXIT_CHECK_MS),
        })
          .then(async (r) => {
            if (!r.ok || JSON.parse(await r.text()).result !== '0x38') throw new Error('Invalid BSC response');
          })
          .catch(() => {
            throw new Error(EXIT_UNRESPONSIVE);
          });
      }
    } finally {
      restore();
    }
    tightenPagePolicy(PAGE_LOCKDOWN_CSP);
    transport = t;
    ready = true;
    lastUseAt = Date.now();
    startKeepalive();
    return { setupMs: Math.round(performance.now() - t0), gatewayHost: gatewayHost() };
  })();
  starting.then(
    () => phase('ready'),
    (e: unknown) => {
      // The WASM cannot be set up twice in one page, so a failed start needs a reload.
      phase('failed', e instanceof Error ? e.message : String(e));
    },
  );
  return starting;
}

function startKeepalive(): void {
  if (keepaliveTimer) return;
  keepaliveTimer = setInterval(() => {
    // Chrome offscreen documents are hidden even while their popup is open.
    // Keep the testnet connection warm without querying any account.
    const extension = location.protocol === 'chrome-extension:';
    const idle = Date.now() - lastUseAt;
    if (busy || (!extension && document.hidden) || idle < KEEPALIVE_MS || idle > KEEPALIVE_WINDOW_MS) return;
    void mixFetch(extension ? BSC_TESTNET.rpcUrl : BSC_MAINNET.rpcUrl, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'eth_chainId', params: [] }),
      signal: AbortSignal.timeout(25_000),
    })
      .then((r) => r.text())
      .catch(() => undefined);
  }, KEEPALIVE_MS);
}

async function assertTunnelUsable(): Promise<void> {
  const state = await getTunnelState().catch(() => null);
  if (state && state.state !== 'ready') {
    throw new Error('The mixnet connection in this tab has closed. Reload the page to connect again.');
  }
}

export async function runBrowserFlow(
  flow: 'balance-sync' | 'agent-quote' | 'opbnb-sync' | 'testnet-balance' | 'testnet-transfer',
  input: { address?: string; amount?: string; transfer?: TestnetTransferInput },
  onEvent: (e: RunEvent) => void,
): Promise<void> {
  const emit = (e: RunEvent) => {
    try {
      onEvent(e);
    } catch {
      // UI hooks cannot affect routing.
    }
  };
  const events: EgressEvent[] = [];
  const workerBlockedBefore = workerRecords.filter((r) => !r.allowed).length;
  const cspBefore = cspViolations.length;
  const guardBefore = guard?.blocked.length ?? 0;
  const t0 = performance.now();
  const summarize = (): RunSummary => ({
    requests: events.length,
    mixnetMs: events.reduce((sum, e) => sum + e.durationMs, 0),
    totalMs: Math.round(performance.now() - t0),
    newViolations:
      workerRecords.filter((r) => !r.allowed).length - workerBlockedBefore + (cspViolations.length - cspBefore),
    newBlockedAttempts: (guard?.blocked.length ?? 0) - guardBefore,
  });

  if (busy) {
    emit({ type: 'error', message: 'A flow is already running in this tab.', summary: summarize() });
    return;
  }
  busy = true;
  try {
    await startBrowserRuntime();
    await assertTunnelUsable();
    emit({ type: 'accepted', flow, at: new Date().toISOString() });
    // Each run gets its own transport view so its egress log only holds this run's requests.
    const view = {
      route: 'mixnet' as const,
      request: async (...args: Parameters<MixTransport['request']>) => {
        const t0r = performance.now();
        const startedAt = new Date().toISOString();
        const url = new URL(args[0]);
        const base = { flowId: args[2].flowId, step: args[2].step, route: 'mixnet' as const, method: args[1].method, url: url.href, host: url.hostname, startedAt, rpcMethods: args[2].rpcMethods };
        try {
          if (flow === 'testnet-balance') args[1] = { ...args[1], timeoutMs: 18_000 };
          const res = await transport!.request(...args);
          record({ ...base, durationMs: Math.round(performance.now() - t0r), status: res.status, ok: res.status < 400 });
          return res;
        } catch (error) {
          record({ ...base, durationMs: Math.round(performance.now() - t0r), status: null, ok: false, error: error instanceof Error ? error.message : String(error) });
          throw error;
        }
      },
    };
    const record = (event: EgressEvent) => {
      events.push(event);
      const { url: _url, ...rest } = event;
      emit({ type: 'egress', event: rest });
    };
    const progress = (event: FlowProgressEvent) => emit({ type: 'progress', event });

    let result: unknown;
    if (flow === 'balance-sync') {
      const address = (input.address ?? '').trim();
      if (!/^0x[0-9a-fA-F]{40}$/.test(address)) throw new Error('Enter a 0x address with 40 hex characters.');
      result = await runBalanceSync({ address: address as `0x${string}` }, { transport: view, progress });
    } else if (flow === 'agent-quote') {
      result = await runAgentQuote({ amountBnb: validateAmount(input.amount ?? '1') }, { transport: view, progress });
    } else if (flow === 'opbnb-sync') {
      const address = (input.address ?? '').trim();
      if (!/^0x[0-9a-fA-F]{40}$/.test(address)) throw new Error('Enter a 0x address with 40 hex characters.');
      result = await runOpbnbSync({ address: address as `0x${string}` }, { transport: view, progress });
    } else {
      if (flow === 'testnet-balance') {
        if (!input.address || !isAddress(input.address)) throw new Error('Invalid address.');
        result = await runTestnetBalance(input.address, { transport: view });
      } else {
        const tx = input.transfer;
        if (flow !== 'testnet-transfer' || !tx?.to || !isAddress(tx.to) || tx.to === zeroAddress ||
            !tx.amountTbnb || typeof tx.confirm !== 'function') throw new Error('Invalid testnet transfer.');
        result = await runTestnetTransfer({
          privateKey: tx.privateKey, to: tx.to, amountTbnb: validateAmount(tx.amountTbnb), confirm: tx.confirm,
        }, { transport: view, progress });
      }
    }
    const summary = summarize();
    if (summary.newViolations > 0 || summary.newBlockedAttempts > 0) {
      emit({ type: 'error', message: 'A connection outside the mixnet was attempted during this run.', summary });
    } else {
      emit({ type: 'result', result, summary });
    }
  } catch (error) {
    emit({ type: 'error', message: error instanceof Error ? error.message : String(error), summary: summarize() });
  } finally {
    busy = false;
    lastUseAt = Date.now();
  }
}

/**
 * One JSON-RPC call through this tab's mixnet route. Only the SDK's allowlisted methods
 * are sent, there is no retry and no clearnet fallback: a failed route is an error.
 */
export async function requestBrowserRpc<T = unknown>({ chain = 'bsc', method, params }: {
  chain?: ChainKey;
  method: string;
  params?: readonly unknown[];
}): Promise<T> {
  if (typeof chain !== 'string' || !Object.prototype.hasOwnProperty.call(CHAINS_BY_KEY, chain)) {
    throw new Error(`Unsupported RPC chain: ${String(chain)}`);
  }
  assertAllowedSdkRpcMethod(method);
  if (params !== undefined && !Array.isArray(params)) throw new Error(`RPC method ${method} requires array params`);
  await startBrowserRuntime();
  await assertTunnelUsable();
  const workerBlockedBefore = workerRecords.filter((r) => !r.allowed).length;
  const cspBefore = cspViolations.length;
  const guardBefore = guard?.blocked.length ?? 0;
  try {
    const rpc = new BnbRpcClient({ transport: transport!, chain: CHAINS_BY_KEY[chain], flowId: `browser-rpc:${chain}` });
    const result = await rpc.call<T>(method, params ?? [], `rpc:${chain}:${method}`);
    if (workerRecords.filter((r) => !r.allowed).length > workerBlockedBefore || cspViolations.length > cspBefore ||
        (guard?.blocked.length ?? 0) > guardBefore) {
      throw new Error('A connection outside the mixnet was attempted during this request.');
    }
    return result;
  } finally {
    lastUseAt = Date.now();
  }
}

function hostOfUrl(raw: string): string | null {
  try {
    const u = new URL(raw, location.href);
    return u.protocol === 'blob:' || u.protocol === 'data:' ? null : u.hostname;
  } catch {
    return null;
  }
}

export function getBrowserEvidence() {
  const hosts = new Set<string>([location.hostname]);
  // Chrome also writes Resource Timing entries for requests the CSP refused; those never
  // left the browser, so refused hosts are not counted as contacted. Scripts, styles, fonts
  // and images are 'self' only under the dashboard CSP, so a cross-origin entry of that kind
  // (the CDN's injected analytics script) was refused even when no report reached the page.
  const connectInitiators = new Set(['fetch', 'xmlhttprequest', 'beacon', 'other']);
  for (const entry of performance.getEntriesByType('resource') as PerformanceResourceTiming[]) {
    const h = hostOfUrl(entry.name);
    if (!h || refusedHosts.has(h)) continue;
    if (h !== location.hostname && !connectInitiators.has(entry.initiatorType)) continue;
    hosts.add(h);
  }
  for (const r of workerRecords) if (r.allowed && r.host) hosts.add(r.host);
  return {
    ready,
    gatewayHost: gatewayHost(),
    pinnedGatewayCount,
    tunnelHosts: [...new Set(workerRecords.filter((r) => r.allowed && r.host).map((r) => r.host))],
    directHosts: [...hosts],
    workerConnections: workerRecords.map((r) => ({ ...r })),
    workerBlocked: workerRecords.filter((r) => !r.allowed).map((r) => ({ ...r })),
    cspViolations: cspViolations.map((v) => ({ ...v })),
    blockedAttempts: (guard?.blocked ?? []).map((b) => ({ ...b })),
  };
}

/** Resolves true when the browser reported a CSP violation for `target` within `ms`. */
function waitForViolation(target: string, from: number, ms = 1_500): Promise<boolean> {
  const host = new URL(target).host;
  return new Promise((resolve) => {
    const deadline = Date.now() + ms;
    const tick = () => {
      if (cspViolations.slice(from).some((v) => v.blockedURI.includes(host))) return resolve(true);
      if (Date.now() > deadline) return resolve(false);
      setTimeout(tick, 50);
    };
    tick();
  });
}

/**
 * Tries each browser egress API against a BNB RPC host twice: through the guarded API,
 * then through the untouched native API so the CSP is tested on its own. Needs the tunnel
 * to be up, because only then has the page narrowed WebSockets to 'self'.
 */
export async function runBypassProbes(): Promise<ProbeResult[]> {
  await startBrowserRuntime();
  const g = ensureGuard();
  const n = g.native;
  type Probe = { api: string; target: string; guarded: () => unknown; raw: () => unknown };
  const body = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'eth_blockNumber', params: [] });
  const probes: Probe[] = [
    { api: 'fetch', target: PROBE_HTTPS, guarded: () => fetch(PROBE_HTTPS, { method: 'POST', body }), raw: () => n.fetch(PROBE_HTTPS, { method: 'POST', body }) },
    {
      api: 'XMLHttpRequest',
      target: PROBE_HTTPS,
      guarded: () => new XMLHttpRequest().open('POST', PROBE_HTTPS),
      raw: () => {
        const x = new n.XMLHttpRequest();
        (n.xhrOpen as (method: string, url: string) => void).call(x, 'POST', PROBE_HTTPS);
        x.send(body);
      },
    },
    { api: 'WebSocket', target: PROBE_WSS, guarded: () => new WebSocket(PROBE_WSS), raw: () => new n.WebSocket(PROBE_WSS) },
    {
      api: 'WebSocket (Trojan :9001)',
      target: PROBE_TROJAN_WSS,
      guarded: () => new WebSocket(PROBE_TROJAN_WSS),
      raw: () => new n.WebSocket(PROBE_TROJAN_WSS),
    },
    { api: 'EventSource', target: PROBE_HTTPS, guarded: () => new EventSource(PROBE_HTTPS), raw: () => new n.EventSource(PROBE_HTTPS) },
    { api: 'sendBeacon', target: PROBE_HTTPS, guarded: () => navigator.sendBeacon(PROBE_HTTPS, body), raw: () => n.sendBeacon(PROBE_HTTPS, body) },
  ];

  const results: ProbeResult[] = [];
  for (const p of probes) {
    const before = g.blocked.length;
    try {
      await p.guarded();
    } catch {
      // Expected: the guard throws or rejects.
    }
    const guardBlocked = g.blocked.length > before;
    const from = cspViolations.length;
    try {
      const out = p.raw();
      if (out instanceof Promise) await out.catch(() => undefined);
    } catch {
      // A synchronous throw here is the browser refusing the call.
    }
    const cspBlocked = await waitForViolation(p.target, from);
    results.push({
      api: p.api,
      target: new URL(p.target).host,
      blocked: guardBlocked && cspBlocked,
      guard: guardBlocked,
      csp: cspBlocked,
      detail: `${guardBlocked ? 'Guard refused' : 'Guard did not refuse'}; ${cspBlocked ? 'browser policy refused the raw API too' : 'browser policy did not report a refusal'}.`,
    });
  }
  return results;
}

/**
 * Compares the address this site sees for the visitor with the address a server sees
 * when the visitor's browser reaches it through the mixnet, then asks this site whether
 * that exit address belongs to a registered Nym node.
 */
export async function checkExitIp(): Promise<{
  siteSees: string | null;
  mixnetExit: string | null;
  durationMs: number;
  exitNode: NymExitNodeMatch | null;
}> {
  await startBrowserRuntime();
  const site = await fetch('/api/client-ip', { cache: 'no-store' })
    .then((r) => r.json() as Promise<{ ip: string | null }>)
    .catch(() => ({ ip: null }));
  const t0 = performance.now();
  let exit: string | null;
  let durationMs: number;
  busy = true;
  try {
    const res = await transport!.request(
      'https://api.ipify.org/?format=json',
      { method: 'GET', timeoutMs: 45_000 },
      { flowId: 'browser-exit-ip-echo', step: 'ip-echo' },
    );
    exit = (JSON.parse(res.bodyText) as { ip?: string }).ip ?? null;
    durationMs = Math.round(performance.now() - t0);
  } finally {
    busy = false;
    lastUseAt = Date.now();
  }
  // Best effort: a static host or the extension has no such endpoint.
  const exitNode = exit
    ? await fetch(`/api/exit-node?ip=${encodeURIComponent(exit)}`, { cache: 'no-store' })
      .then((r) => (r.ok ? (r.json() as Promise<unknown>) : null))
      .then((j) => (j && typeof j === 'object' ? (j as NymExitNodeMatch) : null))
      .catch(() => null)
    : null;
  return { siteSees: site.ip, mixnetExit: exit, durationMs, exitNode };
}
