#!/usr/bin/env node
/**
 * Runs the browser build in headless Chrome against a running dashboard and records,
 * from outside the page, every connection the browser process opened (page and worker).
 * That outside view is the ground truth; the page's own evidence is recorded beside it.
 *
 *   npm run serve            # in another terminal
 *   npm run browser-evidence -- --url http://127.0.0.1:8799
 *
 * Writes evidence/browser-<timestamp>.json (gitignored; holds unmasked IPs).
 */
import { mkdir, writeFile } from 'node:fs/promises';
import { parseArgs } from 'node:util';
import { chromium } from 'playwright-core';
import { BSC_MAINNET, OPBNB_MAINNET, DEFILLAMA_BNB_PRICE_URL } from '../src/bnb/chains.js';

const { values } = parseArgs({
  options: {
    url: { type: 'string', default: 'http://127.0.0.1:8799/' },
    address: { type: 'string', default: '0x000000000000000000000000000000000000dEaD' },
    runs: { type: 'string', default: '3' },
    channel: { type: 'string', default: 'chrome' },
  },
});
const runs = Math.max(1, Number(values.runs));

interface WireRecord {
  kind: 'http' | 'websocket';
  url: string;
  host: string;
  outcome: string;
}

const browser = await chromium.launch({ channel: values.channel, headless: true });
const context = await browser.newContext();
const page = await context.newPage();
const wire: WireRecord[] = [];
const origin = (raw: string) => {
  try {
    const u = new URL(raw);
    return { url: u.protocol === 'blob:' || u.protocol === 'data:' ? u.protocol : u.origin, host: u.host };
  } catch {
    return { url: raw.slice(0, 40), host: '' };
  }
};
page.on('requestfinished', async (r) => {
  const res = await r.response().catch(() => null);
  wire.push({ kind: 'http', ...origin(r.url()), outcome: `status ${res?.status() ?? '?'}` });
});
page.on('requestfailed', (r) => wire.push({ kind: 'http', ...origin(r.url()), outcome: `failed: ${r.failure()?.errorText ?? '?'}` }));
page.on('websocket', (ws) => wire.push({ kind: 'websocket', ...origin(ws.url()), outcome: 'opened' }));

const startedAt = new Date().toISOString();
await page.goto(values.url!, { waitUntil: 'load' });
// Plain JS source: tsx would otherwise inject helpers that do not exist in the page.
const inPage = `(async ({ address, runs }) => {
  const m = await import('/browser/nymlane-browser.js');
  const collect = async (flow, input) => {
    const events = [];
    const t0 = performance.now();
    await m.runBrowserFlow(flow, input, (e) => events.push(e));
    const last = events.at(-1);
    return {
      ok: last?.type === 'result',
      wallMs: Math.round(performance.now() - t0),
      summary: last?.summary ?? null,
      error: last?.type === 'error' ? last.message : undefined,
      egress: events.filter((e) => e.type === 'egress').map((e) => e.event),
    };
  };
  const setup = await m.startBrowserRuntime();
  const flows = { 'balance-sync': [], 'agent-quote': [], 'opbnb-sync': [] };
  for (let i = 0; i < runs; i++) {
    flows['balance-sync'].push(await collect('balance-sync', { address }));
    flows['agent-quote'].push(await collect('agent-quote', { amount: '1' }));
    flows['opbnb-sync'].push(await collect('opbnb-sync', { address }));
  }
  const ip = await m.checkExitIp().catch((e) => ({ error: e.message }));
  const probes = await m.runBypassProbes();
  return { setup, flows, ip, probes, page: m.getBrowserEvidence(), userAgent: navigator.userAgent };
})(${JSON.stringify({ address: values.address, runs })})`;
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const result: any = await page.evaluate(inPage);
const finishedAt = new Date().toISOString();
await browser.close();

const forbidden = new Set([
  new URL(BSC_MAINNET.rpcUrl).host,
  new URL(OPBNB_MAINNET.rpcUrl).host,
  new URL(DEFILLAMA_BNB_PRICE_URL).host,
  'bsc-rpc.publicnode.com', 'api.ipify.org', 'evil-gateway.example', 'evil-gateway.example:9001',
]);
const leaked = wire.filter((w) => forbidden.has(w.host) && !w.outcome.startsWith('failed: csp'));
const isLoopback = (ip: string | null | undefined): boolean =>
  typeof ip === 'string' && /^(127\.0\.0\.1|::1|::ffff:127\.0\.0\.1)$/i.test(ip.trim());
const targetHost = new URL(values.url!).hostname.toLowerCase();
const isLocalTarget = targetHost === '127.0.0.1' || targetHost === 'localhost' || targetHost === '::1' || targetHost === '[::1]';
const checks = {
  setup: typeof result.setup?.setupMs === 'number',
  flowsSucceeded: Object.values(result.flows).every((list) => (list as Array<{ ok: boolean }>).every((r) => r.ok)),
  exitIpDiffers:
    'mixnetExit' in result.ip &&
    Boolean(result.ip.siteSees) &&
    Boolean(result.ip.mixnetExit) &&
    result.ip.mixnetExit !== result.ip.siteSees &&
    (isLocalTarget || !isLoopback(result.ip.siteSees)),
  probesBlocked: result.probes.length >= 6 && result.probes.every((p: { blocked: boolean }) => p.blocked),
  noDirectRpcOnWire: leaked.length === 0,
};

const evidence = {
  schemaVersion: 1,
  kind: 'browser',
  startedAt,
  finishedAt,
  target: values.url,
  runsPerFlow: runs,
  browser: result.userAgent,
  checks,
  wire,
  leaked,
  ...result,
};
await mkdir('evidence', { recursive: true });
const file = `evidence/browser-${startedAt.replace(/[:.]/g, '-')}.json`;
await writeFile(file, `${JSON.stringify(evidence, null, 2)}\n`);
console.log(JSON.stringify(checks));
console.log(`Written: ${file}`);
process.exit(Object.values(checks).every(Boolean) ? 0 : 1);
