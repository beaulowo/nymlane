#!/usr/bin/env node
/**
 * Nymlane dashboard server.
 *
 * One long-lived ShieldedRuntime serves every live run. The browser -> server leg is
 * clearnet by nature (listed in the flow registry as `dashboard-static-assets`); the
 * server -> BSC RPC leg only ever uses `runtime.transport` (mixnet).
 *
 * The guard wraps outbound client APIs only, so this inbound HTTP server keeps working
 * after the runtime enters its app phase.
 */
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { readFile, stat } from 'node:fs/promises';
import http from 'node:http';
import { isIP } from 'node:net';
import { extname, join, normalize, resolve } from 'node:path';
import { isAddress, type Address, type Hex } from 'viem';
import { runAgentQuote } from './bnb/flows/agent-quote.js';
import { runBalanceSync } from './bnb/flows/balance-sync.js';
import { BSC_MAINNET } from './bnb/chains.js';
import { runOpbnbSync } from './bnb/flows/opbnb-sync.js';
import { runTestnetTransfer } from './bnb/flows/testnet-transfer.js';
import { TransportError } from './core/errors.js';
import {
  fetchNymDescribedNodes,
  matchNymExitNodeFromPayload,
  type NymExitNodeMatch,
} from './core/nym-directory.js';
import { getTunnelState } from '@nymproject/mix-fetch';
import { ShieldedRuntime } from './core/runtime.js';
import type { EgressEvent, FlowProgressEvent } from './core/types.js';
import { requestPath } from './core/url.js';
import { validateAmount } from './bnb/inputs.js';
import { relayEndpoint } from './fast-config.js';
import { dashboardCsp } from './browser/policy.js';

const ROOT = process.cwd();
const relay = process.env.NYMLANE_RELAY_URL;
const WEB_DIR = resolve(ROOT, relay ? 'dist/fast-web' : 'web');
const REPORT_FILES: Record<string, string> = {
  '/routing-report.md': resolve(ROOT, 'reports/routing-report.md'),
  '/routing-report.json': resolve(ROOT, 'reports/routing-report.json'),
};
const PORT = Number(process.env.PORT ?? 8799);
const HOST = process.env.HOST ?? '127.0.0.1';
// Testnet funds are finite (a few dozen transfers), so writes are spaced globally.
const TRANSFER_COOLDOWN_MS = Number(process.env.NYMLANE_TRANSFER_COOLDOWN_MS ?? 10 * 60_000);
const RESTART_DELAY_MS = 30_000;
// Measured on 2026-12-16: an idle tunnel stalls within 2-3 minutes (exit gateway goes silent),
// while one small request every 30 s kept it healthy for 6.5+ minutes. So the server keeps it
// warm and replaces it when probes keep failing.
const HEALTH_INTERVAL_MS = Number(process.env.NYMLANE_HEALTH_INTERVAL_MS ?? 30_000);
const HEALTH_TIMEOUT_MS = 25_000;
const MAX_HEALTH_FAILURES = 3;
// The described-nodes JSON is ~2.5 MB and changes slowly, so one copy serves every visitor.
const DIRECTORY_TTL_MS = 5 * 60_000;

const MIME: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.woff2': 'font/woff2',
  '.json': 'application/json; charset=utf-8',
  '.md': 'text/markdown; charset=utf-8',
  '.png': 'image/png',
};

const envPath = resolve(ROOT, '.env.local');
if (existsSync(envPath)) process.loadEnvFile(envPath);

type RunEvent =
  | { type: 'accepted'; flow: string; at: string }
  | { type: 'progress'; event: FlowProgressEvent }
  | { type: 'egress'; event: Omit<EgressEvent, 'url'> }
  | { type: 'result'; result: unknown; summary: RunSummary }
  | { type: 'error'; message: string; summary?: RunSummary };

interface RunSummary {
  requests: number;
  mixnetMs: number;
  totalMs: number;
  newViolations: number;
  newBlockedAttempts: number;
}

let runtime: ShieldedRuntime | null = null;
let runtimeState: 'starting' | 'ready' | 'failed' = 'starting';
let runtimeError: string | null = null;
let runtimeStartedAt: string | null = null;
let activeListener: ((event: EgressEvent) => void) | null = null;
let busy = false;
// Pending while the periodic probe holds the lock, so a run can wait for it.
let probing: Promise<void> | null = null;
// Persisted so a restart cannot reset the testnet transfer spacing.
const STATE_PATH = resolve(ROOT, '.nymlane-state.json');
let lastTransferAt = 0;
try {
  lastTransferAt = Number(JSON.parse(readFileSync(STATE_PATH, 'utf8')).lastTransferAt) || 0;
} catch {
  // No saved state yet.
}
let runsServed = 0;
let recycling = false;
let healthFailures = 0;
let lastHealthAt: string | null = null;
let lastTrafficAt = 0;

async function startRuntime(): Promise<void> {
  runtimeState = 'starting';
  runtimeError = null;
  const next = new ShieldedRuntime({
    onEgress: (event) => activeListener?.(event),
  });
  try {
    await next.start();
    runtime = next;
    console.log(
      `[runtime] tunnel up in ${next.transport.snapshot().setupMs}ms; tunnel hosts=${[...next.monitor.tunnelHosts].join(', ')}`,
    );
    // The first request after setup often times out, so only open the runner once a probe
    // has crossed the mixnet end to end.
    for (let attempt = 1; attempt <= MAX_HEALTH_FAILURES; attempt++) {
      if (await probe(next)) break;
      if (attempt === MAX_HEALTH_FAILURES) {
        await recycleRuntime('warm-up probes failed');
        return;
      }
    }
    runtimeState = 'ready';
    runtimeStartedAt = new Date().toISOString();
    console.log('[runtime] ready: warm-up probe crossed the mixnet');
  } catch (error) {
    runtimeState = 'failed';
    runtimeError = error instanceof Error ? error.message : String(error);
    console.error(`[runtime] failed: ${runtimeError}; retrying in ${RESTART_DELAY_MS / 1000}s`);
    setTimeout(() => void startRuntime(), RESTART_DELAY_MS);
  }
}

/**
 * The Nym WASM client allows one tunnel per process, so a stalled tunnel is replaced by
 * exiting and letting the supervisor (systemd Restart=always) start a fresh process.
 * Flows are refused meanwhile (fail-closed).
 */
async function recycleRuntime(reason: string): Promise<void> {
  if (recycling) return;
  recycling = true;
  runtimeState = 'starting';
  console.error(`[runtime] tunnel stalled (${reason}); exiting so the supervisor starts a fresh tunnel`);
  server.close();
  await runtime?.close().catch(() => undefined);
  process.exit(75);
}

async function probe(rt: ShieldedRuntime): Promise<boolean> {
  try {
    const res = await rt.transport.request(
      BSC_MAINNET.rpcUrl,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'eth_blockNumber', params: [] }),
        timeoutMs: HEALTH_TIMEOUT_MS,
      },
      { flowId: 'dashboard-tunnel-health', step: 'probe', rpcMethods: ['eth_blockNumber'] },
    );
    if (res.status < 200 || res.status >= 300) throw new Error(`HTTP ${res.status}`);
    lastHealthAt = new Date().toISOString();
    lastTrafficAt = Date.now();
    return true;
  } catch (error) {
    console.error(`[health] probe failed: ${error instanceof Error ? error.message : error}`);
    return false;
  }
}

async function healthCheck(): Promise<void> {
  if (!runtime || runtimeState !== 'ready' || busy || recycling) return;
  // A successful run in the last interval already kept the tunnel warm.
  if (healthFailures === 0 && Date.now() - lastTrafficAt < HEALTH_INTERVAL_MS) return;
  // Claim the lock before any await so a run cannot start in between and lose its lock.
  busy = true;
  let probeDone!: () => void;
  probing = new Promise((resolve) => (probeDone = resolve));
  const rt = runtime;
  let ok = false;
  let failedState: string | null = null;
  try {
    const state = await getTunnelState().catch(() => null);
    if (state?.state === 'failed' || state?.state === 'shutdown') failedState = state.state;
    else ok = await probe(rt);
  } finally {
    busy = false;
    probing = null;
    probeDone();
  }
  if (failedState) {
    await recycleRuntime(`tunnel reported ${failedState}`);
    return;
  }
  healthFailures = ok ? 0 : healthFailures + 1;
  if (healthFailures >= MAX_HEALTH_FAILURES) await recycleRuntime(`${healthFailures} health probes failed`);
  // Confirm a failure quickly instead of waiting a full interval.
  else if (healthFailures > 0) setTimeout(() => void healthCheck(), 5_000);
}

function statusPayload() {
  const snap = runtime?.snapshot();
  const transferConfigured = Boolean(process.env.NYMLANE_TESTNET_PRIVATE_KEY);
  const nextTransferAt = lastTransferAt ? lastTransferAt + TRANSFER_COOLDOWN_MS : 0;
  return {
    state: runtimeState,
    error: runtimeError,
    startedAt: runtimeStartedAt,
    node: process.versions.node,
    phase: snap?.phase ?? 'boot',
    tunnel: snap?.tunnel ?? null,
    tunnelHostCount: snap?.tunnelHosts.length ?? 0,
    appConnections: runtime ? runtime.monitor.appConnections().length : null,
    appConnectionsOutsideTunnel: snap ? snap.violations.length : null,
    blockedAttempts: snap ? snap.blockedAttempts.length : null,
    busy,
    runsServed,
    lastHealthAt,
    transfer: {
      configured: transferConfigured,
      cooldownMs: TRANSFER_COOLDOWN_MS,
      availableAt: nextTransferAt > Date.now() ? new Date(nextTransferAt).toISOString() : null,
    },
  };
}

function sendJson(res: http.ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
  });
  res.end(JSON.stringify(body));
}

async function readBody(req: http.IncomingMessage, limit = 4096): Promise<string> {
  let size = 0;
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    size += (chunk as Buffer).length;
    if (size > limit) throw new Error('Request body too large');
    chunks.push(chunk as Buffer);
  }
  return Buffer.concat(chunks).toString('utf8');
}

async function handleRun(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
  let input: { flow?: string; address?: string; amount?: string };
  try {
    input = JSON.parse(await readBody(req));
  } catch {
    sendJson(res, 400, { error: 'Send a JSON body with a flow.' });
    return;
  }

  const flow = input.flow;
  if (
    flow !== 'balance-sync' &&
    flow !== 'agent-quote' &&
    flow !== 'opbnb-sync' &&
    flow !== 'testnet-transfer'
  ) {
    sendJson(res, 400, { error: 'Unknown flow.' });
    return;
  }
  // The probe usually takes about a second. Refusing a visitor for it would look like a failed run.
  if (probing) await probing;
  if (!runtime || runtimeState !== 'ready') {
    sendJson(res, 503, { error: 'The mixnet tunnel is not ready yet. Try again shortly.' });
    return;
  }
  if (busy) {
    sendJson(res, 409, { error: 'Another run is crossing the mixnet. Try again in a few seconds.' });
    return;
  }

  let address: Address | undefined;
  let amount: string | undefined;
  try {
    if (flow === 'balance-sync' || flow === 'opbnb-sync') {
      if (typeof input.address !== 'string' || !isAddress(input.address.trim(), { strict: false })) {
        throw new Error('Enter a 0x address with 40 hex characters.');
      }
      address = input.address.trim() as Address;
    } else if (flow === 'agent-quote') {
      amount = validateAmount(input.amount ?? '1');
    } else {
      if (!process.env.NYMLANE_TESTNET_PRIVATE_KEY) {
        throw new Error('Testnet transfers are not configured on this server.');
      }
      const wait = lastTransferAt + TRANSFER_COOLDOWN_MS - Date.now();
      if (lastTransferAt && wait > 0) {
        throw new Error(
          `Testnet transfers are spaced to save faucet funds. Next one opens in ${Math.ceil(wait / 60_000)} min.`,
        );
      }
    }
  } catch (error) {
    sendJson(res, 400, { error: error instanceof Error ? error.message : String(error) });
    return;
  }

  busy = true;
  if (flow === 'testnet-transfer') {
    lastTransferAt = Date.now();
    try {
      writeFileSync(STATE_PATH, JSON.stringify({ lastTransferAt }), { mode: 0o600 });
    } catch (error) {
      console.error('[state] could not save transfer time', error);
    }
  }
  const rt = runtime;
  res.writeHead(200, {
    'content-type': 'application/x-ndjson; charset=utf-8',
    'cache-control': 'no-store',
    'x-accel-buffering': 'no',
  });
  const emit = (event: RunEvent) => {
    if (!res.writableEnded) res.write(`${JSON.stringify(event)}\n`);
  };
  emit({ type: 'accepted', flow, at: new Date().toISOString() });

  const violationsBefore = rt.monitor.violations.length;
  const blockedBefore = rt.blockedAttempts.length;
  const events: EgressEvent[] = [];
  activeListener = (event) => {
    events.push(event);
    if (event.ok) lastTrafficAt = Date.now();
    // The full URL can carry a query; host + step are enough for the log.
    const { url: _url, ...rest } = event;
    emit({ type: 'egress', event: rest });
  };
  const progress = (event: FlowProgressEvent) => emit({ type: 'progress', event });
  const t0 = performance.now();
  const summarize = (): RunSummary => ({
    requests: events.length,
    mixnetMs: events.reduce((sum, e) => sum + e.durationMs, 0),
    totalMs: Math.round(performance.now() - t0),
    newViolations: rt.monitor.violations.length - violationsBefore,
    newBlockedAttempts: rt.blockedAttempts.length - blockedBefore,
  });

  let transportFailed = false;
  try {
    let result: unknown;
    if (flow === 'balance-sync') {
      result = await runBalanceSync({ address: address! }, { transport: rt.transport, progress });
    } else if (flow === 'agent-quote') {
      result = await runAgentQuote({ amountBnb: amount }, { transport: rt.transport, progress });
    } else if (flow === 'opbnb-sync') {
      result = await runOpbnbSync({ address: address! }, { transport: rt.transport, progress });
    } else {
      result = await runTestnetTransfer(
        {
          privateKey: process.env.NYMLANE_TESTNET_PRIVATE_KEY as Hex,
          to: process.env.NYMLANE_TESTNET_RECIPIENT as Address | undefined,
        },
        { transport: rt.transport, progress },
      );
    }
    const summary = summarize();
    // Per-run check: a long-lived tunnel may legitimately reconnect, so only new
    // violations during this run fail it.
    if (summary.newViolations > 0) {
      emit({ type: 'error', message: 'A native connection outside the tunnel opened during this run.', summary });
    } else {
      runsServed += 1;
      emit({ type: 'result', result, summary });
    }
  } catch (error) {
    emit({ type: 'error', message: error instanceof Error ? error.message : String(error), summary: summarize() });
    if (error instanceof TransportError || (error as { cause?: unknown })?.cause instanceof TransportError) {
      transportFailed = true;
    }
  } finally {
    activeListener = null;
    busy = false;
    res.end();
    // A single failed run never restarts the process; it only triggers an early probe.
    if (transportFailed) setTimeout(() => void healthCheck(), 1_000);
  }
}

let directoryCache: { at: number; payload: unknown } | null = null;
let directoryLoading: Promise<unknown> | null = null;

/**
 * Public Nym directory, fetched at most once per TTL. `validator.nymtech.net` is a frozen tunnel
 * host, so the egress guard lets this through; any other host would be refused (fail-closed).
 */
async function nymDirectory(): Promise<unknown> {
  if (directoryCache && Date.now() - directoryCache.at < DIRECTORY_TTL_MS) return directoryCache.payload;
  directoryLoading ??= fetchNymDescribedNodes()
    .then((payload) => {
      directoryCache = { at: Date.now(), payload };
      return payload;
    })
    .finally(() => {
      directoryLoading = null;
    });
  return directoryLoading;
}

/**
 * The browser sends the exit address its mixnet echo returned, never its own. The address is
 * matched in memory and is neither logged nor echoed back.
 */
async function handleExitNode(url: string | undefined, res: http.ServerResponse): Promise<void> {
  const ip = new URL(url ?? '/', 'http://localhost').searchParams.get('ip') ?? '';
  if (!/^[0-9a-fA-F:.]{3,45}$/.test(ip) || isIP(ip) === 0) {
    sendJson(res, 400, { error: 'Send ?ip= with an IPv4 or IPv6 address.' });
    return;
  }
  try {
    sendJson(res, 200, matchNymExitNodeFromPayload(ip, await nymDirectory()));
  } catch (error) {
    const body: NymExitNodeMatch = {
      matched: false,
      checkedAt: new Date().toISOString(),
      totalNodesChecked: 0,
      error: error instanceof Error ? error.message : String(error),
    };
    sendJson(res, 502, body);
  }
}

/**
 * Cloudflare rewrites cache-control on .js/.css to a 4-hour browser TTL, so a visitor could
 * run a stale app.js against a fresh index.html. Asset URLs carry the file's mtime and size,
 * which changes them on every deploy, including static-only copies with no restart.
 */
const VERSIONED: Record<string, Array<[string, string]>> = {
  [join(WEB_DIR, 'wallet-route.html')]: [['./browser/route.js', 'browser/route.js']],
  [join(WEB_DIR, 'browser/route.js')]: [['./nymlane-browser.js', 'browser/nymlane-browser.js']],
  [join(WEB_DIR, 'wallet.html')]: [
    ['./wallet.css', 'wallet.css'],
    ['./browser/wallet.js', 'browser/wallet.js'],
  ],
  [join(WEB_DIR, 'browser/wallet.js')]: [['./nymlane-browser.js', 'browser/nymlane-browser.js']],
  [join(WEB_DIR, 'index.html')]: [
    ['./styles.css', 'styles.css'],
    ['./app.js', 'app.js'],
  ],
  [join(WEB_DIR, 'app.js')]: [['./browser/nymlane-browser.js', 'browser/nymlane-browser.js']],
};

async function versionAssetUrls(path: string, body: Buffer): Promise<Buffer> {
  const refs = VERSIONED[path];
  if (!refs) return body;
  let text = body.toString('utf8');
  for (const [ref, rel] of refs) {
    const info = await stat(join(WEB_DIR, rel)).catch(() => null);
    if (!info) continue;
    const v = `${Math.round(info.mtimeMs).toString(36)}${info.size.toString(36)}`;
    text = text.split(ref).join(`${ref}?v=${v}`);
  }
  return Buffer.from(text);
}

async function serveFile(
  res: http.ServerResponse,
  path: string,
  cache: string,
  acceptEncoding = '',
): Promise<boolean> {
  try {
    const info = await stat(path);
    if (!info.isFile()) return false;
    // The browser bundle carries the Nym client WASM (~18 MB); its Brotli copy is ~4 MB.
    const brotli = /\bbr\b/.test(acceptEncoding) && existsSync(`${path}.br`);
    let body: Buffer = await readFile(brotli ? `${path}.br` : path);
    if (!brotli) body = await versionAssetUrls(path, body);
    const headers: http.OutgoingHttpHeaders = {
      'content-type': MIME[extname(path)] ?? 'application/octet-stream',
      'cache-control': cache,
      'x-content-type-options': 'nosniff',
      vary: 'Accept-Encoding',
    };
    if (brotli) headers['content-encoding'] = 'br';
    if (extname(path) === '.html') {
      headers['content-security-policy'] = dashboardCsp(
        path === join(WEB_DIR, 'wallet.html') ? 'wallet' :
        path === join(WEB_DIR, 'wallet-route.html') ? 'route' : 'dashboard',
      );
      if (relay && path === join(WEB_DIR, 'wallet.html')) {
        headers['content-security-policy'] = headers['content-security-policy'].replace("connect-src 'self'", "connect-src 'self' " + relayEndpoint(relay).href);
      }
      headers['referrer-policy'] = 'no-referrer';
    }
    res.writeHead(200, headers);
    res.end(body);
    return true;
  } catch {
    return false;
  }
}

const server = http.createServer((req, res) => {
  // An exception here would end the process, so one malformed request could take the site down.
  const path = requestPath(req.url);
  if (path === null) {
    sendJson(res, 400, { error: 'Invalid request URL.' });
    return;
  }

  void (async () => {
    if (path === '/api/status' && req.method === 'GET') {
      sendJson(res, 200, statusPayload());
      return;
    }
    if (path === '/api/client-ip' && req.method === 'GET') {
      // The port is bound to localhost and reached only through the Cloudflare tunnel,
      // so its header carries the visitor's address. Returned to them, never stored.
      const header = req.headers['cf-connecting-ip'];
      const ip = (typeof header === 'string' && header) || req.socket.remoteAddress || null;
      res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
      res.end(JSON.stringify({ ip }));
      return;
    }
    if (path === '/api/run' && req.method === 'POST') {
      await handleRun(req, res);
      return;
    }
    if (path === '/api/exit-node' && req.method === 'GET') {
      await handleExitNode(req.url, res);
      return;
    }
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      sendJson(res, 405, { error: 'Method not allowed' });
      return;
    }
    const report = REPORT_FILES[path];
    if (report && (await serveFile(res, report, 'no-cache'))) return;

    const rel = path === '/' ? 'index.html' : decodeURIComponent(path.slice(1));
    const target = normalize(join(WEB_DIR, rel));
    if (target.startsWith(WEB_DIR + '/') || target === WEB_DIR) {
      const cache = rel.startsWith('fonts/')
        ? 'public, max-age=31536000, immutable'
        : rel.startsWith('browser/')
          ? 'public, max-age=600'
          : 'no-cache';
      if (!target.endsWith('.br') && (await serveFile(res, target, cache, String(req.headers['accept-encoding'] ?? ''))))
        return;
    }
    sendJson(res, 404, { error: 'Not found' });
  })().catch((error) => {
    console.error('[server]', error);
    if (!res.headersSent) sendJson(res, 500, { error: 'Internal error' });
    else res.end();
  });
});

server.listen(PORT, HOST, () => {
  console.log(`[server] Nymlane dashboard on http://${HOST}:${PORT}`);
  void startRuntime();
  setInterval(() => void healthCheck(), HEALTH_INTERVAL_MS).unref();
});

const shutdown = async () => {
  server.close();
  await runtime?.close().catch(() => undefined);
  process.exit(0);
};
process.on('SIGINT', () => void shutdown());
process.on('SIGTERM', () => void shutdown());
