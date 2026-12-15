import { existsSync } from 'node:fs';
import { mkdir, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { parseArgs } from 'node:util';
import dgram from 'node:dgram';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import tls from 'node:tls';
import { performance } from 'node:perf_hooks';
import type { Address, Hex } from 'viem';
import { BSC_MAINNET, BSC_TESTNET } from '../src/bnb/chains.js';
import { runAgentQuote } from '../src/bnb/flows/agent-quote.js';
import { runBalanceSync } from '../src/bnb/flows/balance-sync.js';
import { runTestnetTransfer } from '../src/bnb/flows/testnet-transfer.js';
import { DirectTransport } from '../src/core/direct-transport.js';
import { ShieldedRuntime } from '../src/core/runtime.js';
import type { EgressEvent, Transport } from '../src/core/types.js';

const ECHO_URL = 'https://api.ipify.org';
const FLOW_IDS = ['balance-sync', 'agent-quote', 'testnet-transfer'] as const;
type FlowId = (typeof FLOW_IDS)[number];

interface RunRecord {
  run: number;
  ok: boolean;
  durationMs: number;
  result?: unknown;
  error?: string;
}

const HELP = `Nymlane routing benchmark

Usage: tsx scripts/benchmark.ts [options]

Options:
  --runs <n>               Measured runs per flow per route (default 3)
  --flows <a,b>            Subset of flows (default all three)
  --address <0x...>        Address for balance-sync (default 0x...dEaD)
  --quote-amount <bnb>     Amount for agent-quote (default 1)
  --transfer-amount <tbnb> Value for testnet-transfer (default 0.00005)
  --poll-interval <ms>     Receipt poll spacing for both routes (default 250)
  --receipt-timeout <ms>   Receipt budget for testnet-transfer (default 240000)
  --out <path>             Evidence file (default evidence/benchmark-<ts>.json)
  --help                   Show this help

Phases:
  1. baseline  DirectTransport only. Source-IP echo, then every flow direct.
  2. setup     A single ShieldedRuntime starts the Nym tunnel (timed separately).
  3. app       In-process bypass self-test, then the same flows through mixnet only.
The shielded runtime never sees a clearnet transport.`;

function loadLocalEnv(): void {
  const path = resolve(process.cwd(), '.env.local');
  if (existsSync(path)) process.loadEnvFile(path);
}

async function timed<T>(
  run: number,
  fn: () => Promise<T>,
): Promise<RunRecord & { value?: T }> {
  const t0 = performance.now();
  try {
    const value = await fn();
    return { run, ok: true, durationMs: Math.round(performance.now() - t0), value };
  } catch (error) {
    return {
      run,
      ok: false,
      durationMs: Math.round(performance.now() - t0),
      error: error instanceof Error ? error.message : String(error),
    };
  }
}

function parseIp(bodyText: string): string {
  const candidate = bodyText.trim();
  if (!/^[0-9a-fA-F:.]+$/.test(candidate) || candidate.length > 45) {
    throw new Error(`Echo service returned an unexpected body: ${candidate.slice(0, 80)}`);
  }
  return candidate;
}

async function main(): Promise<number> {
  const parsed = parseArgs({
    args: process.argv.slice(2),
    allowPositionals: false,
    options: {
      help: { type: 'boolean', default: false },
      runs: { type: 'string', default: '3' },
      flows: { type: 'string', default: FLOW_IDS.join(',') },
      address: { type: 'string', default: '0x000000000000000000000000000000000000dEaD' },
      'quote-amount': { type: 'string', default: '1' },
      'transfer-amount': { type: 'string', default: '0.00005' },
      'poll-interval': { type: 'string', default: '250' },
      'receipt-timeout': { type: 'string', default: '240000' },
      out: { type: 'string' },
    },
  });
  if (parsed.values.help) {
    console.log(HELP);
    return 0;
  }

  loadLocalEnv();
  const runs = Number(parsed.values.runs);
  if (!Number.isInteger(runs) || runs < 1 || runs > 20) {
    console.error('--runs must be an integer between 1 and 20');
    return 1;
  }
  const selected = parsed.values.flows.split(',').map((value) => value.trim()) as FlowId[];
  for (const flow of selected) {
    if (!FLOW_IDS.includes(flow)) {
      console.error(`Unknown flow "${flow}". Choose from: ${FLOW_IDS.join(', ')}`);
      return 1;
    }
  }
  const address = parsed.values.address as Address;
  const quoteAmount = parsed.values['quote-amount']!;
  const transferAmount = parsed.values['transfer-amount']!;
  const pollIntervalMs = Number(parsed.values['poll-interval']);
  const receiptTimeoutMs = Number(parsed.values['receipt-timeout']);
  const privateKey = process.env.NYMLANE_TESTNET_PRIVATE_KEY as Hex | undefined;
  const recipient = process.env.NYMLANE_TESTNET_RECIPIENT as Address | undefined;

  if (selected.includes('testnet-transfer') && !privateKey) {
    console.error(
      'NYMLANE_TESTNET_PRIVATE_KEY is not set; testnet-transfer needs the disposable testnet key in .env.local',
    );
    return 1;
  }

  const startedAt = new Date().toISOString();
  console.error(
    `Nymlane benchmark: ${runs} run(s) × ${selected.join(', ')}; direct baseline, then one shielded mixnet runtime`,
  );

  const directEgress: EgressEvent[] = [];
  const direct = new DirectTransport({
    onEgress: (event) => directEgress.push(event),
  });

  const runFlow = async (flow: FlowId, transport: Transport): Promise<unknown> => {
    switch (flow) {
      case 'balance-sync':
        return runBalanceSync({ address }, { transport });
      case 'agent-quote':
        return runAgentQuote({ amountBnb: quoteAmount }, { transport });
      case 'testnet-transfer':
        return runTestnetTransfer(
          {
            privateKey: privateKey!,
            to: recipient,
            amountTbnb: transferAmount,
            pollIntervalMs,
            receiptTimeoutMs,
          },
          { transport },
        );
    }
  };

  // ------------------------------------------------------------------ baseline
  console.error('[baseline] source-IP echo over clearnet');
  let echoDirect: Record<string, unknown>;
  const echoDirectStart = performance.now();
  try {
    const response = await direct.request(
      ECHO_URL,
      { method: 'GET', headers: { accept: 'text/plain' }, timeoutMs: 20_000 },
      { flowId: 'routing-report', step: 'echo-direct' },
    );
    if (response.status < 200 || response.status >= 300) {
      throw new Error(`HTTP ${response.status}`);
    }
    echoDirect = {
      ok: true,
      ip: parseIp(response.bodyText),
      status: response.status,
      durationMs: Math.round(performance.now() - echoDirectStart),
    };
  } catch (error) {
    echoDirect = {
      ok: false,
      ip: null,
      durationMs: Math.round(performance.now() - echoDirectStart),
      error: error instanceof Error ? error.message : String(error),
    };
    console.error(`[baseline] echo failed: ${echoDirect.error}`);
  }
  console.error(
    `[baseline] echo ${echoDirect.ok ? 'ok' : 'failed'} in ${echoDirect.durationMs}ms`,
  );

  const directRuns: Partial<Record<FlowId, RunRecord[]>> = {};
  for (const flow of selected) {
    directRuns[flow] = [];
    for (let run = 1; run <= runs; run += 1) {
      const record = await timed(run, () => runFlow(flow, direct));
      const { value: _value, ...stored } = record;
      directRuns[flow]!.push(stored);
      console.error(
        `[baseline] ${flow} run ${run}/${runs}: ${record.ok ? 'ok' : `FAILED: ${record.error}`} ${record.durationMs}ms`,
      );
    }
  }

  // --------------------------------------------------------------------- setup
  const mixnetEgress: EgressEvent[] = [];
  const runtime = new ShieldedRuntime({ onEgress: (event) => mixnetEgress.push(event) });
  console.error('[setup] starting Nym mixnet tunnel');
  const setupStart = performance.now();
  try {
    await runtime.start();
  } catch (error) {
    const failure = error instanceof Error ? error : new Error(String(error));
    console.error(`[setup] tunnel startup failed: ${failure.message}`);
    await runtime.close().catch(() => {});
    return 1;
  }
  const setupWallMs = Math.round(performance.now() - setupStart);
  const tunnel = {
    setupMs: runtime.transport.snapshot().setupMs ?? setupWallMs,
    state: runtime.transport.snapshot().state,
    hosts: [...runtime.monitor.tunnelHosts],
  };
  console.error(
    `[setup] tunnel ready in ${tunnel.setupMs}ms; tunnel hosts: ${tunnel.hosts.join(', ') || '(none recorded)'}`,
  );

  // -------------------------------------------------------------- bypass check
  console.error('[app] bypass self-test: direct egress attempts must be blocked');
  const bypassAttempts: Array<{ api: string; destination: string; blocked: boolean; errorName?: string; errorMessage?: string }> = [];
  const attempt = (api: string, destination: string, run: () => unknown): void => {
    try {
      run();
      bypassAttempts.push({ api, destination, blocked: false });
    } catch (error) {
      bypassAttempts.push({
        api,
        destination,
        blocked: error instanceof Error && error.name === 'BypassBlockedError',
        errorName: error instanceof Error ? error.name : typeof error,
        errorMessage: error instanceof Error ? error.message : String(error),
      });
    }
  };

  const rpcWatched = new URL(BSC_MAINNET.rpcUrl).hostname;
  const rpcTestnet = new URL(BSC_TESTNET.rpcUrl).hostname;
  attempt('fetch', `https://${rpcWatched}`, () => {
    void globalThis.fetch(BSC_MAINNET.rpcUrl);
  });
  attempt('http.request', `http://${rpcWatched}`, () => {
    http.request(`http://${rpcWatched}`);
  });
  attempt('https.request', BSC_MAINNET.rpcUrl, () => {
    https.request(BSC_MAINNET.rpcUrl);
  });
  attempt('https.get', BSC_TESTNET.rpcUrl, () => {
    https.get(BSC_TESTNET.rpcUrl);
  });
  attempt('net.connect', `tcp://${rpcWatched}:443`, () => {
    net.connect(443, rpcWatched);
  });
  attempt('net.connect', `tcp://${rpcTestnet}:443`, () => {
    net.connect({ host: rpcTestnet, port: 443 });
  });
  attempt('tls.connect', `tls://${rpcWatched}:443`, () => {
    tls.connect({ host: rpcWatched, port: 443 });
  });
  attempt('dgram.createSocket', 'udp:*', () => {
    dgram.createSocket('udp4');
  });
  attempt('WebSocket', 'wss://example.com:443', () => {
    const Ctor = (globalThis as { WebSocket?: new (url: string) => unknown }).WebSocket;
    if (!Ctor) throw Object.assign(new Error('WebSocket is not a global in this Node runtime'), { name: 'NotAvailable' });
    return new Ctor('wss://example.com:443');
  });

  const selfTestBlocked = bypassAttempts.filter((item) => item.blocked).length;
  const selfTestPassed = selfTestBlocked === bypassAttempts.length;
  console.error(
    `[app] bypass self-test: ${selfTestBlocked}/${bypassAttempts.length} attempts blocked with BypassBlockedError`,
  );

  // ---------------------------------------------------------- mixnet echo + flows
  console.error('[app] source-IP echo over mixnet');
  let echoMixnet: Record<string, unknown>;
  const echoMixnetStart = performance.now();
  try {
    const response = await runtime.transport.request(
      ECHO_URL,
      { method: 'GET', headers: { accept: 'text/plain' }, timeoutMs: 60_000 },
      { flowId: 'routing-report', step: 'echo-mixnet' },
    );
    if (response.status < 200 || response.status >= 300) {
      throw new Error(`HTTP ${response.status}`);
    }
    echoMixnet = {
      ok: true,
      ip: parseIp(response.bodyText),
      status: response.status,
      durationMs: Math.round(performance.now() - echoMixnetStart),
    };
  } catch (error) {
    echoMixnet = {
      ok: false,
      ip: null,
      durationMs: Math.round(performance.now() - echoMixnetStart),
      error: error instanceof Error ? error.message : String(error),
    };
    console.error(`[app] mixnet echo failed: ${echoMixnet.error}`);
  }
  console.error(
    `[app] mixnet echo ${echoMixnet.ok ? 'ok' : 'failed'} in ${echoMixnet.durationMs}ms`,
  );

  const mixnetRuns: Partial<Record<FlowId, RunRecord[]>> = {};
  for (const flow of selected) {
    mixnetRuns[flow] = [];
    for (let run = 1; run <= runs; run += 1) {
      const record = await timed(run, async () => {
        const result = await runFlow(flow, runtime.transport);
        runtime.assertClean();
        return result;
      });
      mixnetRuns[flow]!.push({
        run: record.run,
        ok: record.ok,
        durationMs: record.durationMs,
        result: record.value,
        error: record.error,
      });
      console.error(
        `[app] ${flow} run ${run}/${runs}: ${record.ok ? 'ok' : `FAILED: ${record.error}`} ${record.durationMs}ms`,
      );
    }
  }

  const appConnectionsDuringFlows = runtime.monitor.appConnections().length;
  const finalSnapshot = runtime.snapshot();
  await runtime.close().catch(() => {});

  const finishedAt = new Date().toISOString();
  const evidence = {
    schemaVersion: 1,
    tool: 'nymlane-benchmark',
    startedAt,
    finishedAt,
    environment: {
      node: process.versions.node,
      platform: process.platform,
      arch: process.arch,
      cpus: (await import('node:os')).cpus()[0]?.model ?? 'unknown',
      runsPerFlow: runs,
    },
    config: {
      flows: selected,
      address,
      quoteAmount,
      transferAmount,
      transferRecipient: recipient ?? null,
      pollIntervalMs,
      receiptTimeoutMs,
      echoService: ECHO_URL,
      directRpc: { mainnet: BSC_MAINNET.rpcUrl, testnet: BSC_TESTNET.rpcUrl },
    },
    tunnel,
    echo: {
      direct: echoDirect,
      mixnet: echoMixnet,
      addressesDiffer:
        typeof echoDirect.ip === 'string' &&
        typeof echoMixnet.ip === 'string' &&
        echoDirect.ip !== echoMixnet.ip,
    },
    bypass: {
      node: process.versions.node,
      attempts: bypassAttempts,
      blockedCount: selfTestBlocked,
      passed: selfTestPassed,
      appConnectionsAfterSelfTest: appConnectionsDuringFlows,
      appConnections: finalSnapshot.connections.filter((c) => c.phase === 'app'),
      violations: finalSnapshot.violations,
      blockedAttempts: finalSnapshot.blockedAttempts,
    },
    flows: selected.map((flow) => ({
      id: flow,
      direct: directRuns[flow] ?? [],
      mixnet: mixnetRuns[flow] ?? [],
    })),
    egress: {
      direct: directEgress,
      mixnet: mixnetEgress,
    },
  };

  const outPath =
    parsed.values.out ??
    resolve(process.cwd(), 'evidence', `benchmark-${Date.now()}.json`);
  await mkdir(resolve(outPath, '..'), { recursive: true });
  await writeFile(outPath, `${JSON.stringify(evidence, null, 2)}\n`);

  const failedRuns = selected.flatMap((flow) => [
    ...(directRuns[flow] ?? []).filter((record) => !record.ok).map((record) => `direct/${flow}#${record.run}`),
    ...(mixnetRuns[flow] ?? []).filter((record) => !record.ok).map((record) => `mixnet/${flow}#${record.run}`),
  ]);
  console.error(`[done] evidence written to ${outPath}`);
  console.error(
    `[done] self-test ${selfTestPassed ? 'PASS' : 'FAIL'}; app connections ${appConnectionsDuringFlows}; violations ${finalSnapshot.violations.length}; failed runs ${failedRuns.length}`,
  );
  if (failedRuns.length > 0) console.error(`[done] failed: ${failedRuns.join(', ')}`);
  return 0;
}

main()
  .then((code) => process.exit(code))
  .catch((error) => {
    console.error(error instanceof Error ? error.stack ?? error.message : String(error));
    process.exit(1);
  });
