import { existsSync } from 'node:fs';
import { mkdir, readdir, readFile, stat, writeFile } from 'node:fs/promises';
import { basename, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import type { NymExitNodeMatch } from '../src/core/nym-directory.js';
import { OUTBOUND_FLOW_CATALOG, SUPPORT_FLOWS, USER_FLOWS, userFlowById } from '../src/core/registry.js';
import type { MixDnsCheckItem, MixWsCheckResult } from '../src/core/tri-transport.js';

interface RunRecord {
  run: number;
  ok: boolean;
  durationMs: number;
  result?: Record<string, unknown> | null;
  error?: string;
}

interface BypassAttempt {
  api: string;
  destination: string;
  blocked: boolean;
  errorName?: string;
  errorMessage?: string;
}

interface EchoSide {
  ok: boolean;
  ip: string | null;
  status?: number;
  durationMs?: number;
  error?: string;
}

interface NegativeControl {
  passed: boolean;
  target: string;
  caughtHost: string | null;
  caughtPort: number | null;
  caughtCount: number;
  error?: string;
}

interface TriTransportEvidence {
  mixDns: MixDnsCheckItem[];
  mixWebSocket: MixWsCheckResult | null;
  error?: string;
}

interface Evidence {
  schemaVersion: number;
  tool: string;
  startedAt: string;
  finishedAt: string;
  environment: {
    node: string;
    platform: string;
    arch: string;
    cpus: string;
    runsPerFlow: number;
  };
  config: {
    flows: string[];
    address: string;
    quoteAmount: string;
    transferAmount: string;
    transferRecipient: string | null;
    pollIntervalMs: number;
    receiptTimeoutMs: number;
    echoService: string;
    directRpc: { mainnet: string; testnet: string; opbnb?: string };
    selfTransfer?: boolean;
    wrapAmount?: string;
  };
  tunnel: { setupMs: number | null; state: string | null; hosts: string[] };
  echo: {
    direct: EchoSide;
    mixnet: EchoSide;
    addressesDiffer: boolean;
    /** Older evidence files predate the directory check. */
    exitNodeMatch?: NymExitNodeMatch | null;
  };
  bypass: {
    node: string;
    attempts: BypassAttempt[];
    blockedCount: number;
    passed: boolean;
    appConnectionsAfterSelfTest: number;
    appConnections: Array<{ phase: string; host: string; port: number; at: string }>;
    violations: Array<{ phase: string; host: string; port: number; at: string; action: string }>;
    blockedAttempts: Array<{ api: string; destination: string; at: string }>;
    negativeControl?: NegativeControl;
  };
  triTransport?: TriTransportEvidence | null;
  flows: Array<{ id: string; direct: RunRecord[]; mixnet: RunRecord[] }>;
  egress: {
    direct: Array<{ route: string; host: string; durationMs: number; status: number | null; ok: boolean }>;
    mixnet: Array<{ route: string; host: string; durationMs: number; status: number | null; ok: boolean }>;
  };
}

interface RouteStats {
  ok: boolean;
  runs: number;
  successes: number;
  samples: number[];
  median: number | null;
  min: number | null;
  max: number | null;
}

const HELP = `Nymlane routing report generator

Usage: tsx scripts/build-report.ts [options]

Options:
  --evidence <path>   Benchmark evidence JSON (default: newest evidence/benchmark-*.json)
  --browser-evidence <path>
                      Browser-mode evidence JSON (default: newest evidence/browser-*.json, optional)
  --out-dir <dir>     Output directory (default reports)
  --help              Show this help

Writes <out-dir>/routing-report.md and <out-dir>/routing-report.json.
IP addresses are masked to documentation ranges in both outputs.`;

function median(samples: number[]): number | null {
  if (samples.length === 0) return null;
  const sorted = [...samples].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  const value =
    sorted.length % 2 === 1 ? sorted[mid]! : ((sorted[mid - 1]! + sorted[mid]!) / 2);
  return Math.round(value);
}

function stats(records: RunRecord[]): RouteStats {
  const success = records.filter((record) => record.ok);
  const samples = success.map((record) => record.durationMs);
  if (samples.length === 0) {
    return {
      ok: false,
      runs: records.length,
      successes: 0,
      samples,
      median: null,
      min: null,
      max: null,
    };
  }
  return {
    ok: true,
    runs: records.length,
    successes: success.length,
    samples,
    median: median(samples),
    min: Math.min(...samples),
    max: Math.max(...samples),
  };
}

function fmtMs(ms: number | null | undefined): string {
  if (ms === null || ms === undefined) return '—';
  return `${ms.toLocaleString('en-US')} ms`;
}

function fmtSigned(ms: number | null): string {
  if (ms === null) return '—';
  return `${ms >= 0 ? '+' : ''}${ms.toLocaleString('en-US')} ms`;
}

function fmtRatio(ratio: number | null): string {
  if (ratio === null) return '—';
  return `×${ratio.toFixed(2)}`;
}

function fmtToken(value: string, maxDecimals = 6): string {
  const negative = value.startsWith('-');
  const unsigned = negative ? value.slice(1) : value;
  const [whole = '0', fraction = ''] = unsigned.split('.');
  const grouped = whole.replace(/\B(?=(\d{3})+(?!\d))/g, ',');
  const trimmed = fraction.slice(0, maxDecimals).replace(/0+$/, '');
  return `${negative ? '-' : ''}${grouped}${trimmed ? `.${trimmed}` : ''}`;
}

function escapeCell(value: string): string {
  return value.replace(/\|/g, '\\|').replace(/\s+/g, ' ').trim();
}

/** Replace the real address with a documentation range; roles are never mixed. */
function maskIp(side: 'direct' | 'mixnet'): string {
  return side === 'direct' ? '203.0.113.0/24' : '198.51.100.0/24';
}

function latestSuccess(records: RunRecord[]): Record<string, unknown> | null {
  for (let index = records.length - 1; index >= 0; index -= 1) {
    const record = records[index]!;
    if (record.ok && record.result) return record.result;
  }
  return null;
}

function renderFlowOutput(flowId: string, result: Record<string, unknown> | null): string[] {
  if (!result) return ['Not measured in this evidence file.'];
  if (flowId === 'balance-sync') {
    const tokens = (result.tokens as Array<Record<string, unknown>>) ?? [];
    const native = result.native as Record<string, unknown>;
    return [
      `- **Address:** \`${String(result.address)}\` on **${String(result.chain)}** (chain ${String(result.chainId)})`,
      `- **Block:** ${String(result.blockNumber)} · **Nonce:** ${String(result.nonce)}`,
      `- **BNB:** ${fmtToken(String(native.formatted))} BNB`,
      ...tokens.map(
        (token) =>
          `- **${String(token.symbol)}** (\`${String(token.address)}\`): ${fmtToken(String(token.formatted))}`,
      ),
    ];
  }
  if (flowId === 'agent-quote') {
    const quotes = (result.quotes as Array<Record<string, unknown>>) ?? [];
    const spot = result.spotPriceUsd as Record<string, unknown> | undefined;
    return [
      `- **Chain:** ${String(result.chain)} (chain ${String(result.chainId)}) at block ${String(result.blockNumber)}`,
      `- **Gas price:** ${String(result.gasPriceGwei)} gwei`,
      ...quotes.map((quote) => {
        const out = quote.tokenOut as Record<string, unknown>;
        return `- **${String(quote.pair)}:** ${String(quote.amountInFormatted)} BNB → ${fmtToken(String(quote.amountOutFormatted))} ${String(out.symbol)} (PancakeSwap V2 Router \`${String(result.router)}\`)`;
      }),
      ...(spot
        ? [
            `- **DeFiLlama BNB/USD:** $${fmtToken(String(spot.priceUsd), 2)} (\`${String(spot.source)}\` API over the mixnet, price time ${new Date(Number(spot.timestamp) * 1000).toISOString()})`,
          ]
        : []),
    ];
  }
  if (flowId === 'opbnb-sync') {
    const native = result.native as Record<string, unknown>;
    const wbnb = result.wbnb as Record<string, unknown>;
    return [
      `- **Address:** \`${String(result.address)}\` on **${String(result.chain)}** (chain ${String(result.chainId)})`,
      `- **Block:** ${String(result.blockNumber)} · **Gas price:** ${String(result.gasPriceGwei)} gwei`,
      `- **BNB:** ${fmtToken(String(native.formatted))} BNB`,
      `- **WBNB** (predeploy \`${String(wbnb.address)}\`): ${fmtToken(String(wbnb.formatted))}`,
      `- **Multicall3:** \`${String(result.multicall3)}\` aggregate3, ${result.multicall3Verified ? 'both subcalls succeeded' : 'not verified'}`,
    ];
  }
  if (flowId === 'testnet-wbnb-wrap') {
    const value = result.value as Record<string, unknown>;
    const fee = result.fee as Record<string, unknown>;
    const before = result.wbnbBefore as Record<string, unknown>;
    const after = result.wbnbAfter as Record<string, unknown>;
    const delta = result.wbnbDelta as Record<string, unknown>;
    return [
      `- **Status:** ${String(result.status)} · **Chain:** ${String(result.chain)} (chain ${String(result.chainId)})`,
      `- **Transaction:** [\`${String(result.transactionHash)}\`](${String(result.explorerUrl)})`,
      `- **Call:** \`${String(result.contract)}\`.${String(result.method)} from \`${String(result.from)}\` with ${String(value.formatted)} ${String(value.symbol)}`,
      `- **Block:** ${String(result.blockNumber)} · **Nonce:** ${String(result.nonce)} · **Broadcast:** ${String(result.broadcast)} · **Receipt polls:** ${String(result.polls)}`,
      `- **Deposit event:** ${result.depositEventVerified ? 'verified in the receipt logs' : 'missing'}`,
      `- **WBNB balance:** ${fmtToken(String(before.formatted), 8)} → ${fmtToken(String(after.formatted), 8)} (delta +${String(delta.formatted)} WBNB)`,
      `- **Fee:** ${String(fee.formatted)} ${String(fee.symbol)} (${String(result.gasUsed)} gas @ ${String(result.effectiveGasPriceGwei)} gwei)`,
    ];
  }
  if (flowId === 'testnet-transfer') {
    const value = result.value as Record<string, unknown>;
    const fee = result.fee as Record<string, unknown>;
    return [
      `- **Status:** ${String(result.status)} · **Chain:** ${String(result.chain)} (chain ${String(result.chainId)})`,
      `- **Transaction:** [\`${String(result.transactionHash)}\`](${String(result.explorerUrl)})`,
      `- **Explorer:** ${String(result.explorerUrl)}`,
      `- **Block:** ${String(result.blockNumber)} · **Nonce:** ${String(result.nonce)} · **Broadcast:** ${String(result.broadcast)} · **Receipt polls:** ${String(result.polls)}`,
      `- **From:** \`${String(result.from)}\``,
      `- **To:** \`${String(result.to)}\``,
      `- **Value:** ${String(value.formatted)} ${String(value.symbol)}`,
      `- **Fee:** ${String(fee.formatted)} ${String(fee.symbol)} (${String(result.gasUsed)} gas @ ${String(result.effectiveGasPriceGwei)} gwei)`,
    ];
  }
  return ['```json', JSON.stringify(result, null, 2), '```'];
}

async function findEvidence(explicit: string | undefined, prefix = 'benchmark'): Promise<string> {
  if (explicit) {
    const path = resolve(process.cwd(), explicit);
    if (!existsSync(path)) throw new Error(`Evidence file not found: ${path}`);
    return path;
  }
  const dir = resolve(process.cwd(), 'evidence');
  if (!existsSync(dir)) {
    throw new Error('No evidence directory; run `npm run benchmark` first or pass --evidence <path>');
  }
  const entries = (await readdir(dir)).filter((name) => name.startsWith(`${prefix}-`) && name.endsWith('.json'));
  if (entries.length === 0) {
    throw new Error(`No ${prefix} evidence files found; run \`npm run ${prefix === 'browser' ? 'browser-evidence' : 'benchmark'}\` first`);
  }
  const withTimes = await Promise.all(
    entries.map(async (name) => ({ name, mtime: (await stat(resolve(dir, name))).mtimeMs })),
  );
  withTimes.sort((a, b) => b.mtime - a.mtime);
  return resolve(dir, withTimes[0]!.name);
}


interface BrowserFlowRun {
  ok: boolean;
  wallMs: number;
  summary: { requests: number; mixnetMs: number; newViolations: number; newBlockedAttempts: number } | null;
  error?: string;
}

interface BrowserEvidence {
  startedAt: string;
  finishedAt: string;
  runsPerFlow: number;
  browser: string;
  checks: Record<string, boolean>;
  wire: Array<{ kind: string; host: string; outcome: string }>;
  setup: { setupMs: number; gatewayHost: string | null };
  flows: Record<string, BrowserFlowRun[]>;
  ip: { siteSees?: string | null; mixnetExit?: string | null; durationMs?: number; exitNode?: NymExitNodeMatch | null; error?: string };
  probes: Array<{ api: string; target: string; blocked: boolean; guard: boolean; csp: boolean }>;
  page?: { pinnedGatewayCount?: number; workerBlocked?: unknown[] };
}

function browserWire(b: BrowserEvidence) {
  const counts = new Map<string, { kind: string; host: string; outcome: string; count: number }>();
  for (const w of b.wire) {
    // Loopback is the local dashboard; any other host is published as recorded.
    const host = w.host === '' ? '(blob: worker script)' : w.host;
    const key = `${w.kind}|${host}|${w.outcome}`;
    const entry = counts.get(key) ?? { kind: w.kind, host, outcome: w.outcome, count: 0 };
    entry.count += 1;
    counts.set(key, entry);
  }
  return [...counts.values()];
}

function browserJson(b: BrowserEvidence, file: string) {
  return {
    evidenceFile: file,
    collectedAt: { startedAt: b.startedAt, finishedAt: b.finishedAt },
    browser: b.browser,
    checks: b.checks,
    setupMs: b.setup.setupMs,
    flows: Object.fromEntries(
      Object.entries(b.flows).map(([id, list]) => [id, list.map((r) => ({ ok: r.ok, wallMs: r.wallMs, mixnetMs: r.summary?.mixnetMs ?? null }))]),
    ),
    sourceIp: {
      siteSees: b.ip.siteSees ? maskIp('direct') : null,
      mixnetExit: b.ip.mixnetExit ? maskIp('mixnet') : null,
      differ: Boolean(b.ip.siteSees && b.ip.mixnetExit && b.ip.siteSees !== b.ip.mixnetExit),
      exitNode: b.ip.exitNode ?? null,
    },
    wire: browserWire(b),
    probes: b.probes,
    pinnedGatewayCount: b.page?.pinnedGatewayCount ?? null,
    workerBlockedCount: b.page?.workerBlocked?.length ?? null,
  };
}

function renderBrowserSection(b: BrowserEvidence, file: string): string[] {
  const out: string[] = [];
  const j = browserJson(b, file);
  out.push('## 5. Browser mode');
  out.push('');
  const flowLabels = Object.keys(b.flows).map((name) => `\`${name}\``).join(', ');
  out.push(
    `The same ${flowLabels} flows, run inside a browser by the visitor's own Nym client (smolmix-wasm in a Web Worker). Collected ${b.startedAt} → ${b.finishedAt} in headless ${b.browser.match(/(Headless)?Chrome\/[\d.]+/)?.[0] ?? 'Chrome'} by \`scripts/browser-evidence.ts\` from \`${file}\`.`,
  );
  out.push('');
  out.push(Object.entries(b.checks).map(([name, pass]) => `\`${name}\` ${pass ? '✓' : '✗'}`).join(' · '));
  out.push('');
  out.push('### What the browser actually connected to');
  out.push('');
  out.push('Recorded by Chrome DevTools Protocol from outside the page, so it covers the page and the mixnet worker and does not rely on Nymlane\'s own accounting.');
  out.push('');
  out.push('| Kind | Host | Outcome | Count |');
  out.push('| --- | --- | --- | ---: |');
  for (const w of j.wire) out.push(`| ${w.kind} | \`${w.host}\` | ${w.outcome} | ${w.count} |`);
  out.push('');
  out.push(
    '- `failed: csp` means Chrome refused the connection before it left the browser. Rows for BNB hosts are the bypass probes below, not flow traffic.',
  );
  if (j.wire.some((w) => w.host === 'static.cloudflareinsights.com')) {
    out.push(
      '- `static.cloudflareinsights.com` is a Web Analytics script the CDN injects into the hosted page. The CSP refuses it too, so it never loads.',
    );
  }
  out.push('');
  out.push('### Source IP');
  out.push('');
  out.push('| Seen by | Masked for publication |');
  out.push('| --- | --- |');
  out.push(`| This dashboard (visitor address) | \`${j.sourceIp.siteSees ?? '—'}\` |`);
  out.push(`| \`api.ipify.org\` through the browser's mixnet client | \`${j.sourceIp.mixnetExit ?? '—'}\` |`);
  out.push('');
  out.push(`**Addresses differ: ${j.sourceIp.differ ? 'yes' : 'no'}**`);
  if (j.sourceIp.exitNode) {
    const n = j.sourceIp.exitNode;
    out.push('');
    if (n.matched) {
      out.push(
        `- **Nym exit node:** matched **Node #${n.nodeId}** (${n.location ?? 'unknown'}, \`${n.hostname ?? 'unnamed'}\`, Ed25519 \`${n.ed25519Key ?? 'n/a'}\`) among ${n.totalNodesChecked} described Nym nodes.`,
      );
    } else {
      out.push(
        `- **Nym exit node:** unmatched among ${n.totalNodesChecked} described Nym nodes${n.error ? ` (${n.error})` : ''}.`,
      );
    }
  }
  out.push('');
  out.push('### Bypass probes');
  out.push('');
  out.push(
    'Each browser egress API is tried against a BNB RPC host twice: through the guarded API, then through the untouched native API, so the browser\'s Content-Security-Policy is tested without the guard.',
  );
  out.push('');
  out.push('| API | Target | Guard | Browser CSP | Result |');
  out.push('| --- | --- | --- | --- | --- |');
  for (const p of b.probes) {
    out.push(`| \`${p.api}\` | \`${p.target}\` | ${p.guard ? 'refused' : 'allowed'} | ${p.csp ? 'refused' : 'allowed'} | ${p.blocked ? 'PASS' : 'FAIL'} |`);
  }
  out.push('');
  out.push('### Latency');
  out.push('');
  out.push(`Tunnel setup in the browser: **${fmtMs(b.setup.setupMs)}** (WASM load, topology, gateway registration, exit selection). Not included below.`);
  out.push('');
  out.push('| Flow | Runs | Wall time per run (mixnet) | Median |');
  out.push('| --- | ---: | --- | ---: |');
  for (const [id, list] of Object.entries(j.flows)) {
    const samples = list.filter((r) => r.ok && typeof r.wallMs === 'number').map((r) => r.wallMs);
    out.push(`| \`${id}\` | ${list.length} | ${samples.map(fmtMs).join(', ') || '—'} | ${fmtMs(median(samples))} |`);
  }
  out.push('');
  out.push('### Enforcement layers in the browser');
  out.push('');
  out.push(
    '1. **Content-Security-Policy header** (`src/browser/policy.ts`): `connect-src` allows this site, `https://validator.nymtech.net` and `wss:` only. The mixnet worker is a `blob:` worker and inherits it, so neither page nor worker can open HTTPS to any BNB host.',
  );
  out.push(
    '2. **Page lockdown:** once the worker exists, the page adds a second policy, `connect-src \'self\'`. Policies intersect, so the page loses `wss:` and the Nym API; the worker keeps what it needs.',
  );
  out.push(
    '3. **Page guard** (`src/browser/page-guard.ts`): cross-origin `fetch`, `XMLHttpRequest`, `WebSocket`, `EventSource` and `sendBeacon` throw before the browser is asked.',
  );
  out.push(
    '4. **Worker shim** (`src/browser/worker-shim.ts`): prepended to the Nym worker before its code runs; records every connection it opens, refuses HTTP(S) outside the Nym API, and pins WebSockets to entry gateways registered in the public Nym directory (`validator.nymtech.net`), host and port.',
  );
  if (typeof j.pinnedGatewayCount === 'number') {
    out.push('');
    out.push(
      `Gateway pinning in this run: **${j.pinnedGatewayCount}** registered Nym gateway hosts loaded; worker connections refused: **${j.workerBlockedCount ?? 0}**.`,
    );
  }
  out.push('');
  out.push('### Limits of browser mode');
  out.push('');
  out.push(
    '- The CSP keeps `wss:` open because entry gateways are ordinary Nym nodes on arbitrary hosts. The worker shim narrows it to gateways registered in the Nym directory, so a BNB WebSocket RPC or an unregistered host is refused inside the worker. A registered gateway is still a third-party node.',
  );
  out.push(
    '- This site sees the visitor\'s IP when it serves the page, and the entry gateway sees it when the tunnel connects. Neither sees the RPC payloads; the RPC provider sees the Nym exit\'s address.',
  );
  out.push(
    '- Extensions and the browser itself (DNS prefetch, safe browsing, sync) are outside any page\'s control.',
  );
  out.push('');
  return out;
}

async function main(): Promise<number> {
  const parsed = parseArgs({
    args: process.argv.slice(2),
    allowPositionals: false,
    options: {
      help: { type: 'boolean', default: false },
      evidence: { type: 'string' },
      'browser-evidence': { type: 'string' },
      'out-dir': { type: 'string', default: 'reports' },
    },
  });
  if (parsed.values.help) {
    console.log(HELP);
    return 0;
  }

  const evidencePath = await findEvidence(parsed.values.evidence);
  const evidence = JSON.parse(await readFile(evidencePath, 'utf8')) as Evidence;
  const browserPath = await findEvidence(parsed.values['browser-evidence'], 'browser').catch((error) => {
    if (parsed.values['browser-evidence']) throw error;
    return null;
  });
  const browser = browserPath ? (JSON.parse(await readFile(browserPath, 'utf8')) as BrowserEvidence) : null;
  const outDir = resolve(process.cwd(), parsed.values['out-dir'] ?? 'reports');
  await mkdir(outDir, { recursive: true });

  const generatedAt = new Date().toISOString();
  const evidenceFile = basename(evidencePath);
  const measuredFlows = USER_FLOWS.map((flow) => {
    const measured = evidence.flows.find((item) => item.id === flow.id);
    const direct = stats(measured?.direct ?? []);
    const mixnet = stats(measured?.mixnet ?? []);
    const addedMs =
      direct.median !== null && mixnet.median !== null ? mixnet.median - direct.median : null;
    const ratio =
      direct.median !== null && mixnet.median !== null && direct.median > 0
        ? mixnet.median / direct.median
        : null;
    const latest = latestSuccess(measured?.mixnet ?? []);
    return { flow, measured, direct, mixnet, addedMs, ratio, latest };
  });

  const allFlowsComplete = measuredFlows.every(
    (item) => item.direct.ok && item.mixnet.ok && item.mixnet.successes === evidence.environment.runsPerFlow,
  );
  const echoOk =
    evidence.echo.direct.ok &&
    evidence.echo.mixnet.ok &&
    evidence.echo.addressesDiffer === true;
  const bypassOk =
    evidence.bypass.passed === true &&
    evidence.bypass.violations.length === 0 &&
    evidence.bypass.appConnections.length === 0;
  const allAppEgressMixnet = evidence.egress.mixnet.every((event) => event.route === 'mixnet');
  const allDirectEgressClearnet = evidence.egress.direct.every((event) => event.route === 'clearnet');
  const exitNodeMatch = evidence.echo.exitNodeMatch ?? null;
  const negativeControl = evidence.bypass.negativeControl ?? null;
  const triTransport = evidence.triTransport ?? null;
  const checks = {
    // Kept for older dashboard builds; it now covers every user flow.
    allThreeFlowsMeasured: allFlowsComplete,
    allFlowsMeasured: allFlowsComplete,
    sourceIpsDiffer: echoOk,
    exitNodeVerified: exitNodeMatch?.matched === true,
    negativeControlPassed: negativeControl?.passed === true,
    bypassSelfTestPassed: evidence.bypass.passed === true,
    noViolations: evidence.bypass.violations.length === 0,
    noAppPhaseNativeConnections: evidence.bypass.appConnections.length === 0,
    allAppEgressMixnet,
    allDirectEgressClearnet,
  };
  if (browser) {
    (checks as Record<string, boolean>).browserMode = Object.values(browser.checks).every(Boolean);
  }
  // A dual-homed exit can use an IP absent from the public directory.
  const requiredPass = Object.entries(checks)
    .filter(([key]) => key !== 'exitNodeVerified')
    .every(([, passed]) => passed);
  const status = requiredPass ? 'PASS' : 'INCOMPLETE';

  const directHosts = [...new Set(evidence.egress.direct.map((event) => event.host))].sort();
  const mixnetHosts = [...new Set(evidence.egress.mixnet.map((event) => event.host))].sort();

  // ----------------------------------------------------------------- markdown
  const lines: string[] = [];
  lines.push('# Nymlane Routing Report');
  lines.push('');
  lines.push(
    `> Generated ${generatedAt} from \`${evidenceFile}\` (evidence collected ${evidence.startedAt} → ${evidence.finishedAt}).`,
  );
  lines.push(
    `> Environment: Node.js ${evidence.environment.node} on ${evidence.environment.platform}/${evidence.environment.arch}, ${evidence.environment.runsPerFlow} run(s) per flow per route.`,
  );
  lines.push('');
  lines.push(
    `## Status: **${status}**`,
  );
  lines.push('');
  const checkLine = Object.entries(checks)
    .map(([name, pass]) => `\`${name}\` ${pass ? '✓' : '✗'}`)
    .join(' · ');
  lines.push(checkLine);
  lines.push('');
  if (status !== 'PASS') {
    lines.push(
      'This evidence file is incomplete: at least one flow or check is missing. The tables below show what was measured; re-run `npm run benchmark -- --runs 3` for a complete report.',
    );
    lines.push('');
  }
  lines.push('## Summary');
  lines.push('');
  lines.push(
    '| Flow | Chain | Route | Direct median | Mixnet median | Added latency | Slowdown |',
  );
  lines.push('| --- | --- | --- | ---: | ---: | ---: | ---: |');
  for (const { flow, direct, mixnet, addedMs, ratio } of measuredFlows) {
    lines.push(
      `| \`${flow.id}\` | ${flow.chain} | mixnet | ${fmtMs(direct.median)} | ${fmtMs(mixnet.median)} | ${fmtSigned(addedMs)} | ${fmtRatio(ratio)} |`,
    );
  }
  lines.push('');
  lines.push(
    `Tunnel setup (process-wide, measured separately from flows): **${fmtMs(evidence.tunnel.setupMs)}**.`,
  );
  lines.push('');

  // Part 1
  lines.push('## 1. Outbound flows');
  lines.push('');
  lines.push(
    'Every destination the runtime contacts, marked **mixnet** or **clearnet**, with the reason for each clearnet flow (`src/core/registry.ts`).',
  );
  lines.push('');
  lines.push('### User flows (all mixnet)');
  lines.push('');
  lines.push('| Flow | Chain | Destination | RPC sequence |');
  lines.push('| --- | --- | --- | --- |');
  for (const flow of USER_FLOWS) {
    lines.push(
      `| \`${flow.id}\` | ${flow.chain} | \`${flow.destination}\` | ${escapeCell((flow.rpcMethods ?? []).join(', '))} |`,
    );
  }
  lines.push('');
  lines.push('### Support flows: Nym control, benchmark and website');
  lines.push('');
  lines.push('| Flow | Kind | Route | Destination | Reason / purpose |');
  lines.push('| --- | --- | --- | --- | --- |');
  for (const flow of SUPPORT_FLOWS) {
    lines.push(
      `| \`${flow.id}\` | ${flow.kind} | ${flow.route} | \`${escapeCell(flow.destination)}\` | ${escapeCell(flow.reason ?? flow.summary)} |`,
    );
  }
  lines.push('');
  lines.push('### Observed in this run');
  lines.push('');
  lines.push(
    `- **App phase (shielded runtime):** ${evidence.egress.mixnet.length} egress request(s), routes: ${
      allAppEgressMixnet ? 'all `mixnet`' : '**MIXED ROUTES — FAIL**'
    }. Hosts: ${mixnetHosts.length > 0 ? mixnetHosts.map((host) => `\`${host}\``).join(', ') : '(none)'}.`,
  );
  lines.push(
    `- **Baseline phase (benchmark-only clearnet):** ${evidence.egress.direct.length} request(s), routes: ${
      allDirectEgressClearnet ? 'all `clearnet`' : '**UNEXPECTED ROUTE — FAIL**'
    }. Hosts: ${directHosts.length > 0 ? directHosts.map((host) => `\`${host}\``).join(', ') : '(none)'}.`,
  );
  lines.push(
    `- **Nym tunnel hosts (setup phase, clearnet by design):** ${
      evidence.tunnel.hosts.length > 0
        ? evidence.tunnel.hosts.map((host) => `\`${host}\``).join(', ')
        : '(none recorded)'
    }. These are the Nym API topology bootstrap and the entry-gateway WebSocket connection required before any packet can enter the mixnet.`,
  );
  lines.push(
    '- **Runtime scope:** flows receive only `ShieldedRuntime.transport` (`MixTransport` → `mixFetch`). `DirectTransport` exists only for the benchmark baseline phase and is never handed to a flow. The dashboard is a separate website flow (static assets from its own origin).',
  );
  lines.push('');

  // Part 2
  lines.push('## 2. Source IP check');
  lines.push('');
  lines.push(
    `One echo service (\`${evidence.config.echoService}\`) was asked for the source IP along both paths.`,
  );
  lines.push('');
  lines.push('| Path | Result | Masked for publication | Echo time |');
  lines.push('| --- | --- | --- | ---: |');
  lines.push(
    `| Direct (clearnet) | ${evidence.echo.direct.ok ? 'responded' : `failed (${evidence.echo.direct.error ?? 'unknown'})`} | \`${evidence.echo.direct.ok ? maskIp('direct') : '—'}\` | ${fmtMs(evidence.echo.direct.durationMs)} |`,
  );
  lines.push(
    `| Mixnet | ${evidence.echo.mixnet.ok ? 'responded' : `failed (${evidence.echo.mixnet.error ?? 'unknown'})`} | \`${evidence.echo.mixnet.ok ? maskIp('mixnet') : '—'}\` | ${fmtMs(evidence.echo.mixnet.durationMs)} |`,
  );
  lines.push('');
  lines.push(`**Addresses differ: ${evidence.echo.addressesDiffer ? 'yes' : 'no'}**`);
  lines.push('');
  lines.push('### Nym Validator Directory Exit Match');
  lines.push('');
  if (!exitNodeMatch) {
    lines.push('Not checked in this evidence file (no mixnet echo, or the evidence predates the directory check).');
  } else {
    lines.push(
      `After the tunnel closed, the unmasked mixnet echo address was compared with the \`ip_address\` lists of **${exitNodeMatch.totalNodesChecked}** nodes in the public Nym directory (\`validator.nymtech.net/api/v2/nym-nodes/described\`, checked ${exitNodeMatch.checkedAt}).`,
    );
    lines.push('');
    if (exitNodeMatch.matched) {
      lines.push('| Field | Value |');
      lines.push('| --- | --- |');
      lines.push('| Result | **matched a registered Nym node** |');
      lines.push(`| Node ID | ${exitNodeMatch.nodeId ?? '—'} |`);
      lines.push(`| Location | ${exitNodeMatch.location ?? '—'} |`);
      lines.push(`| Ed25519 identity key | \`${exitNodeMatch.ed25519Key ?? '—'}\` |`);
      lines.push(`| Declared exit roles | IPR ${exitNodeMatch.exitIpr ? 'yes' : 'no'} · NR ${exitNodeMatch.exitNr ? 'yes' : 'no'} |`);
      lines.push(`| Masked exit address | \`${maskIp('mixnet')}\` |`);
    } else {
      lines.push(
        `**No match**${exitNodeMatch.error ? ` (${escapeCell(exitNodeMatch.error)})` : ''}. An exit can egress from an address it does not announce, so a miss does not mean the request left the mixnet; the differing addresses above remain the routing proof.`,
      );
    }
  }
  lines.push('');
  lines.push(
    '- The direct address is the host\'s own clearnet IP. The mixnet address is the egress IP observed by the destination through the mixnet (the exit gateway\'s egress), so a different address proves the mixnet request did not leave from the host\'s clearnet address.',
  );
  lines.push(
    '- **Masking:** real addresses are withheld from this report and from `routing-report.json`; they appear only in the local, gitignored `evidence/` file. The report shows documentation ranges assigned by path (`203.0.113.0/24` direct, `198.51.100.0/24` mixnet) as Nym\'s routing-report checklist recommends.',
  );
  lines.push(
    '- **Directory match:** the matched node is public Nym infrastructure, so its directory identity is published. The host\'s own address is never sent to the directory and stays masked.',
  );
  lines.push('');

  // Part 3
  lines.push('## 3. Bypass check');
  lines.push('');
  lines.push('### Enforcement');
  lines.push('');
  lines.push(
    'After `setupMixTunnel()` resolves, Nymlane freezes the hosts contacted during setup as the Nym tunnel hosts and installs an in-process egress guard for the whole `app` phase. The guard wraps `globalThis.fetch`, `http.request/get`, `https.request/get`, `net.connect`, `net.createConnection`, `tls.connect`, `globalThis.WebSocket`, and `dgram.createSocket`. Any destination outside the frozen tunnel-host allowlist throws `BypassBlockedError` before the underlying API runs. There is no clearnet fallback in `MixTransport`; a mixnet failure fails the flow.',
  );
  lines.push('');
  lines.push('### Independent detection');
  lines.push('');
  lines.push(
    `A subscriber on Node.js\'s \`net.client.socket\` diagnostics channel records every new TCP connection attempt and the phase in which the socket opened. Node.js requires 22.17+, 24.2+, or 25+; this run used Node.js ${evidence.bypass.node}. Any connection attempt opened in the \`app\` phase whose host is not a frozen tunnel host is a bypass violation, and \`ShieldedRuntime.assertClean()\` fails the flow after every run.`,
  );
  lines.push('');
  lines.push('### Self-test in the app phase');
  lines.push('');
  lines.push('| API | Destination | Expected | Observed | Result |');
  lines.push('| --- | --- | --- | --- | --- |');
  for (const item of evidence.bypass.attempts) {
    lines.push(
      `| \`${item.api}\` | \`${escapeCell(item.destination)}\` | blocked | ${
        item.blocked ? `\`${item.errorName ?? 'BypassBlockedError'}\`` : `**not blocked**${item.errorName ? ` (${item.errorName})` : ''}`
      } | ${item.blocked ? 'PASS' : 'FAIL'} |`,
    );
  }
  lines.push('');
  const bypassMetrics = [
    `**Self-test:** ${evidence.bypass.blockedCount}/${evidence.bypass.attempts.length} direct attempts blocked${evidence.bypass.passed ? '' : ' — ATTENTION'}`,
    `**App-phase native TCP connections recorded:** ${evidence.bypass.appConnections.length} (expected 0)`,
    `**Bypass violations:** ${evidence.bypass.violations.length} (expected 0)`,
    `**Guard-blocked attempts (runtime counter):** ${evidence.bypass.blockedAttempts.length}`,
  ];
  for (const metric of bypassMetrics) lines.push(`- ${metric}`);
  lines.push('');
  if (evidence.bypass.violations.length > 0) {
    lines.push('Violations recorded:');
    lines.push('');
    for (const violation of evidence.bypass.violations) {
      lines.push(
        `- \`${violation.host}:${violation.port}\` opened in phase \`${violation.phase}\` at ${violation.at} (${violation.action})`,
      );
    }
    lines.push('');
  }
  lines.push('### Negative Control (`CAUGHT_FAIL`)');
  lines.push('');
  lines.push(
    'A detector that never fires proves nothing, so after the app metrics above were recorded the benchmark opened one raw TCP socket to a local server with `net.connect` captured before the guard was installed. The guard cannot see it; the independent `net.client.socket` monitor must record it as a violation. The expected outcome is a caught failure.',
  );
  lines.push('');
  if (!negativeControl) {
    lines.push('Not run in this evidence file.');
  } else {
    const caught =
      negativeControl.caughtCount > 0
        ? `${negativeControl.caughtCount} violation(s), first \`${negativeControl.caughtHost ?? '?'}:${negativeControl.caughtPort ?? '?'}\``
        : 'no violation recorded';
    lines.push('| Probe | Target | Expected | Observed | Result |');
    lines.push('| --- | --- | --- | --- | --- |');
    lines.push(
      `| raw \`net.connect\` (unguarded) | \`${negativeControl.target}\` | \`CAUGHT_FAIL\`: monitor records an app-phase violation | ${caught}${negativeControl.error ? ` (${escapeCell(negativeControl.error)})` : ''} | ${negativeControl.passed ? 'PASS' : 'FAIL'} |`,
    );
    lines.push('');
    lines.push(
      '- This deliberate violation is excluded from the counts above, which were copied before the control ran. Loopback is used so the control sends nothing off the host.',
    );
  }
  lines.push('');
  lines.push('### Limits of this check');
  lines.push('');
  lines.push(
    '- This is an application-level, in-process guard plus independent diagnostics, **not a kernel firewall**. Code that bypasses Node\'s instrumented APIs — a native addon, a child process, or raw syscalls — is outside its reach and must be constrained at deployment level (container/network policy, allowlisted process tree).',
  );
  lines.push(
    '- `net.client.socket` reports new TCP connections only. It does not show UDP/QUIC, DNS lookups, or reused keep-alive sockets. Nymlane\'s flows use only the mixnet transport and batch RPC calls; `dgram.createSocket` is blocked by the guard. The monitor is detection-only and never destroys sockets; enforcement is the guard, which stops instrumented APIs before any socket opens.',
  );
  lines.push(
    '- Tunnel-host reuse is allowed during the app phase because the Nym SDK can refresh topology or reconnect its gateway. Those clearnet flows are enumerated in Part 1.',
  );
  lines.push(
    '- Browser mode has no `net.client.socket`. There the worker shim pins every worker WebSocket to an entry gateway registered in the public Nym directory (host and port), and Chrome DevTools Protocol records the wire from outside the page (Part 5).',
  );
  lines.push(
    '- The mixnet hides the user\'s IP from the destination; it does not encrypt what the destination sees in the request itself. The RPC provider still sees wallet addresses, quotes, and signed transactions in payloads, and can correlate by content and timing. The exit gateway sees destination hostnames and TLS protects payloads in transit.',
  );
  lines.push('');

  // Part 4
  lines.push('## 4. Latency');
  lines.push('');
  lines.push(
    `Tunnel setup is measured once per process and excluded from flow timings: **${fmtMs(evidence.tunnel.setupMs)}** (state: \`${evidence.tunnel.state ?? 'unknown'}\`).`,
  );
  lines.push('');
  lines.push('| Flow | Direct samples | Direct median | Mixnet samples | Mixnet median | Added | Slowdown |');
  lines.push('| --- | --- | ---: | --- | ---: | ---: | ---: |');
  for (const { flow, direct, mixnet, addedMs, ratio } of measuredFlows) {
    const directSamples = direct.samples.length > 0 ? direct.samples.map(fmtMs).join(', ') : '—';
    const mixnetSamples = mixnet.samples.length > 0 ? mixnet.samples.map(fmtMs).join(', ') : '—';
    lines.push(
      `| \`${flow.id}\` | ${directSamples} | ${fmtMs(direct.median)} | ${mixnetSamples} | ${fmtMs(mixnet.median)} | ${fmtSigned(addedMs)} | ${fmtRatio(ratio)} |`,
    );
  }
  lines.push('');
  lines.push(
    `- **Method:** each sample is wall-clock time around one complete flow (\`performance.now()\`), including every RPC round trip and, for the testnet writes, local signing, broadcast, receipt polling, and receipt verification. Direct and mixnet runs use identical inputs and parameters.`,
  );
  lines.push(
    `- **Batching:** \`balance-sync\` and \`opbnb-sync\` each send one JSON-RPC batch over one mixnet HTTPS request. \`agent-quote\` sends its RPC batch and the DeFiLlama price request in parallel. \`testnet-transfer\` and \`testnet-wbnb-wrap\` need preflight, broadcast, and at least one receipt poll; the wrap also reads WBNB again after confirmation.`,
  );
  lines.push(
    `- **Receipt polling:** both routes poll every ${evidence.config.pollIntervalMs} ms with a ${evidence.config.receiptTimeoutMs} ms budget. A poll attempt over the mixnet can itself take seconds, so the transfer flow reflects real confirmation UX.`,
  );
  lines.push(
    `- **Sample size:** ${evidence.environment.runsPerFlow} run(s) per flow per route on one host; medians summarise these runs. Mixnet timing varies with gateway assignment, mix-node conditions, and exit availability.`,
  );
  lines.push(
    '- **Tunnel warm:** the tunnel is set up once before the app phase; all flow measurements run against the ready tunnel. Tunnel setup is reported separately above and was not included in the mixnet medians.',
  );
  lines.push('');
  lines.push('### Flow outputs (latest successful mixnet run)');
  lines.push('');
  for (const { flow, latest } of measuredFlows) {
    lines.push(`#### \`${flow.id}\` — ${userFlowById(flow.id)?.summary ?? flow.summary}`);
    lines.push('');
    lines.push(...renderFlowOutput(flow.id, latest));
    lines.push('');
  }

  if (triTransport) {
    lines.push('### Tri-transport checks: mix-dns & mix-websocket');
    lines.push('');
    lines.push(
      'Run in the app phase on the same tunnel, guard and monitor as the flows. A failure is recorded here and never retried over clearnet; these checks do not gate the status.',
    );
    lines.push('');
    lines.push('| Transport | Target | Result | Detail | Time |');
    lines.push('| --- | --- | --- | --- | ---: |');
    for (const item of triTransport.mixDns) {
      lines.push(
        `| mix-dns | \`${item.hostname}\` | ${item.ok ? 'PASS' : 'FAIL'} | ${item.ok ? `resolved to \`${item.resolvedIp}\`` : escapeCell(item.error ?? 'failed')} | ${fmtMs(item.durationMs)} |`,
      );
    }
    const ws = triTransport.mixWebSocket;
    if (ws) {
      const heads = ws.heads.map((head) => `#${head.blockNumber} \`${head.blockHash.slice(0, 10)}…\``).join(', ');
      lines.push(
        `| mix-websocket | \`${ws.url}\` | ${ws.ok ? 'PASS' : 'FAIL'} | ${ws.heads.length} live \`newHeads\` block(s)${heads ? `: ${heads}` : ''}${ws.ok ? '' : ` (${escapeCell(ws.error ?? 'failed')})`} | ${fmtMs(ws.durationMs)} |`,
      );
    }
    if (triTransport.error) {
      lines.push('');
      lines.push(`Tri-transport stopped early: ${escapeCell(triTransport.error)}`);
    }
    lines.push('');
  }

  if (browser && browserPath) lines.push(...renderBrowserSection(browser, basename(browserPath)));

  // Reproduction
  lines.push('## Reproduction');
  lines.push('');
  lines.push('```bash');
  lines.push('npm install');
  lines.push('npm run verify');
  lines.push('# .env.local (gitignored): disposable BSC testnet-only key + recipient');
  lines.push(`npm run benchmark -- --runs ${evidence.environment.runsPerFlow}${evidence.config.selfTransfer ? ' --self-transfer' : ''}`);
  lines.push(`npm run report -- --evidence evidence/${evidenceFile}`);
  lines.push('npm run cli -- flows');
  lines.push('# browser mode: build the bundle, serve, then drive headless Chrome');
  lines.push('npm run build:browser && npm run serve   # another terminal');
  lines.push('npm run browser-evidence -- --url http://127.0.0.1:8799/');
  lines.push('```');
  lines.push('');
  lines.push(
    `Raw evidence for this report: \`evidence/${evidenceFile}\` (local, gitignored; contains the unmasked echo IPs). This report and \`routing-report.json\` are generated from it.`,
  );
  lines.push('');
  lines.push('### Out-of-scope and honesty notes');
  lines.push('');
  lines.push(
    '- On-chain address privacy is out of scope for this track; Nymlane protects network-layer linkage between the user\'s IP and BNB Chain RPC traffic.',
  );
  lines.push(
    '- User flows are read-only on BSC mainnet and opBNB mainnet. The two write flows, `testnet-transfer` and `testnet-wbnb-wrap`, run on BSC testnet (chain 97) with a disposable key and no mainnet funds.',
  );
  lines.push(
    '- A hosted dashboard adds one clearnet leg by nature: the browser fetches the dashboard and calls its own API from the app origin (listed in Part 1). In server mode the sensitive leg, the Node runtime\'s RPC traffic, goes through the mixnet. In browser mode (Part 5) the visitor\'s own RPC traffic goes through a mixnet client in their browser.',
  );
  lines.push('');

  await writeFile(resolve(outDir, 'routing-report.md'), `${lines.join('\n')}\n`);

  // --------------------------------------------------------------------- JSON
  const publicJson = {
    schemaVersion: 1,
    generatedAt,
    status,
    checks,
    evidenceFile,
    collectedAt: { startedAt: evidence.startedAt, finishedAt: evidence.finishedAt },
    environment: evidence.environment,
    config: evidence.config,
    tunnel: evidence.tunnel,
    echo: {
      service: evidence.config.echoService,
      direct: {
        ok: evidence.echo.direct.ok,
        masked: evidence.echo.direct.ok ? maskIp('direct') : null,
        durationMs: evidence.echo.direct.durationMs ?? null,
      },
      mixnet: {
        ok: evidence.echo.mixnet.ok,
        masked: evidence.echo.mixnet.ok ? maskIp('mixnet') : null,
        durationMs: evidence.echo.mixnet.durationMs ?? null,
      },
      different: evidence.echo.addressesDiffer,
      exitNodeMatch,
    },
    bypass: {
      passed: evidence.bypass.passed,
      node: evidence.bypass.node,
      blockedCount: evidence.bypass.blockedCount,
      attempts: evidence.bypass.attempts,
      appConnections: evidence.bypass.appConnections.length,
      violations: evidence.bypass.violations.length,
      blockedAttempts: evidence.bypass.blockedAttempts.length,
      tunnelHosts: evidence.tunnel.hosts,
      negativeControl,
    },
    triTransport,
    egress: {
      appRequests: evidence.egress.mixnet.length,
      appRoutes: [...new Set(evidence.egress.mixnet.map((event) => event.route))],
      appHosts: mixnetHosts,
      baselineRequests: evidence.egress.direct.length,
      baselineRoutes: [...new Set(evidence.egress.direct.map((event) => event.route))],
      baselineHosts: directHosts,
    },
    flows: measuredFlows.map(({ flow, measured, direct, mixnet, addedMs, ratio, latest }) => ({
      id: flow.id,
      title: flow.summary,
      chain: flow.chain,
      destination: flow.destination,
      rpcMethods: flow.rpcMethods ?? [],
      steps: flow.steps,
      measured: Boolean(measured),
      direct,
      mixnet,
      overhead: { addedMs, ratio },
      latestResult: latest,
    })),
    registry: OUTBOUND_FLOW_CATALOG,
    browserMode: browser && browserPath ? browserJson(browser, basename(browserPath)) : null,
  };
  await writeFile(
    resolve(outDir, 'routing-report.json'),
    `${JSON.stringify(publicJson, null, 2)}\n`,
  );

  console.log(`Report status: ${status}`);
  for (const { flow, direct, mixnet, addedMs } of measuredFlows) {
    console.log(
      `  ${flow.id.padEnd(18)} direct ${fmtMs(direct.median).padStart(10)}  mixnet ${fmtMs(mixnet.median).padStart(10)}  added ${fmtSigned(addedMs)}`,
    );
  }
  console.log(`Written: ${resolve(outDir, 'routing-report.md')}`);
  console.log(`Written: ${resolve(outDir, 'routing-report.json')}`);
  return 0;
}

main()
  .then((code) => process.exit(code))
  .catch((error) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
  });
