import { existsSync } from 'node:fs';
import { mkdir, readdir, readFile, stat, writeFile } from 'node:fs/promises';
import { basename, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { OUTBOUND_FLOW_CATALOG, SUPPORT_FLOWS, USER_FLOWS, userFlowById } from '../src/core/registry.js';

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
    directRpc: { mainnet: string; testnet: string };
  };
  tunnel: { setupMs: number | null; state: string | null; hosts: string[] };
  echo: { direct: EchoSide; mixnet: EchoSide; addressesDiffer: boolean };
  bypass: {
    node: string;
    attempts: BypassAttempt[];
    blockedCount: number;
    passed: boolean;
    appConnectionsAfterSelfTest: number;
    appConnections: Array<{ phase: string; host: string; port: number; at: string }>;
    violations: Array<{ phase: string; host: string; port: number; at: string; action: string }>;
    blockedAttempts: Array<{ api: string; destination: string; at: string }>;
  };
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
    return [
      `- **Chain:** ${String(result.chain)} (chain ${String(result.chainId)}) at block ${String(result.blockNumber)}`,
      `- **Gas price:** ${String(result.gasPriceGwei)} gwei`,
      ...quotes.map((quote) => {
        const out = quote.tokenOut as Record<string, unknown>;
        return `- **${String(quote.pair)}:** ${String(quote.amountInFormatted)} BNB → ${fmtToken(String(quote.amountOutFormatted))} ${String(out.symbol)} (PancakeSwap V2 Router \`${String(result.router)}\`)`;
      }),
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

async function findEvidence(explicit: string | undefined): Promise<string> {
  if (explicit) {
    const path = resolve(process.cwd(), explicit);
    if (!existsSync(path)) throw new Error(`Evidence file not found: ${path}`);
    return path;
  }
  const dir = resolve(process.cwd(), 'evidence');
  if (!existsSync(dir)) {
    throw new Error('No evidence directory; run `npm run benchmark` first or pass --evidence <path>');
  }
  const entries = (await readdir(dir)).filter((name) => /^benchmark-.*\.json$/.test(name));
  if (entries.length === 0) {
    throw new Error('No benchmark evidence files found; run `npm run benchmark` first');
  }
  const withTimes = await Promise.all(
    entries.map(async (name) => ({ name, mtime: (await stat(resolve(dir, name))).mtimeMs })),
  );
  withTimes.sort((a, b) => b.mtime - a.mtime);
  return resolve(dir, withTimes[0]!.name);
}

async function main(): Promise<number> {
  const parsed = parseArgs({
    args: process.argv.slice(2),
    allowPositionals: false,
    options: {
      help: { type: 'boolean', default: false },
      evidence: { type: 'string' },
      'out-dir': { type: 'string', default: 'reports' },
    },
  });
  if (parsed.values.help) {
    console.log(HELP);
    return 0;
  }

  const evidencePath = await findEvidence(parsed.values.evidence);
  const evidence = JSON.parse(await readFile(evidencePath, 'utf8')) as Evidence;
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
  const checks = {
    allThreeFlowsMeasured: allFlowsComplete,
    sourceIpsDiffer: echoOk,
    bypassSelfTestPassed: evidence.bypass.passed === true,
    noViolations: evidence.bypass.violations.length === 0,
    noAppPhaseNativeConnections: evidence.bypass.appConnections.length === 0,
    allAppEgressMixnet,
    allDirectEgressClearnet,
  };
  const status = Object.values(checks).every(Boolean) ? 'PASS' : 'INCOMPLETE';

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
  lines.push('### Clearnet flows and benchmark-only flows');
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
  lines.push(
    '- The direct address is the host\'s own clearnet IP. The mixnet address is the egress IP observed by the destination through the mixnet (the exit gateway\'s egress), so a different address proves the mixnet request did not leave from the host\'s clearnet address.',
  );
  lines.push(
    '- **Masking:** real addresses are withheld from this report and from `routing-report.json`; they appear only in the local, gitignored `evidence/` file. The report shows documentation ranges assigned by path (`203.0.113.0/24` direct, `198.51.100.0/24` mixnet) as Nym\'s routing-report checklist recommends.',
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
    `- **Method:** each sample is wall-clock time around one complete flow (\`performance.now()\`), including every RPC round trip and, for \`testnet-transfer\`, local signing, broadcast, receipt polling, and receipt verification. Direct and mixnet runs use identical inputs and parameters.`,
  );
  lines.push(
    `- **Batching:** \`balance-sync\` and \`agent-quote\` each send one JSON-RPC batch over one mixnet HTTPS request, so their mixnet cost is dominated by a single round trip. \`testnet-transfer\` needs preflight, broadcast, and at least one receipt poll.`,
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

  // Reproduction
  lines.push('## Reproduction');
  lines.push('');
  lines.push('```bash');
  lines.push('npm install');
  lines.push('npm run verify');
  lines.push('# .env.local (gitignored): disposable BSC testnet-only key + recipient');
  lines.push(`npm run benchmark -- --runs ${evidence.environment.runsPerFlow}`);
  lines.push(`npm run report -- --evidence evidence/${evidenceFile}`);
  lines.push('npm run cli -- flows');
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
    '- User flows are read-only on BSC mainnet. The only write flow is on BSC testnet (chain 97) with a disposable key and no mainnet funds.',
  );
  lines.push(
    '- A hosted dashboard adds one clearnet leg by nature: the browser fetches the dashboard and calls its own API from the app origin (listed in Part 1). The sensitive leg — the Node runtime\'s RPC traffic — goes through the mixnet.',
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
    },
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
