#!/usr/bin/env node
import { existsSync } from 'node:fs';
import { mkdir, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { parseArgs } from 'node:util';
import type { Address, Hex } from 'viem';
import {
  OUTBOUND_FLOW_CATALOG,
  USER_FLOWS,
  userFlowById,
} from './core/registry.js';
import { ShieldedRuntime } from './core/runtime.js';
import type { EgressEvent, FlowProgressEvent } from './core/types.js';
import { runAgentQuote } from './bnb/flows/agent-quote.js';
import { runBalanceSync } from './bnb/flows/balance-sync.js';
import { runOpbnbSync } from './bnb/flows/opbnb-sync.js';
import { runTestnetTransfer } from './bnb/flows/testnet-transfer.js';
import { runTestnetWbnbWrap } from './bnb/flows/testnet-wbnb-wrap.js';
import { runMixDnsCheck, runMixWebSocketNewHeads } from './core/tri-transport.js';

const TRI_DNS_HOSTS = ['bsc-dataseed.bnbchain.org', 'opbnb-mainnet-rpc.bnbchain.org'];
const TRI_WSS_URL = 'wss://bsc-rpc.publicnode.com';

const HELP = `Nymlane — private network lane for BNB Chain wallets and agents

Usage:
  nymlane flows
  nymlane balance-sync --address <0x...>
  nymlane agent-quote [--amount <bnb>]
  nymlane opbnb-sync --address <0x...>
  nymlane testnet-transfer [--to <0x...>] [--amount <tbnb>]
  nymlane testnet-wbnb-wrap [--amount <tbnb>]
  nymlane tri-transport

Options:
  --json                 Print machine-readable JSON
  --receipt-timeout <ms> testnet write receipt budget (default 180000)
  --poll-interval <ms>   testnet write poll spacing (default 1000)
  -h, --help             Show this help

Every user flow runs exclusively through the Nym mixnet. There is no clearnet fallback.
testnet-wbnb-wrap wraps 0.00001 tBNB by default (max 0.01).
tri-transport resolves BNB RPC hosts with mix-dns and reads live BSC blocks over mix-websocket.
Testnet writes read the key from NYMLANE_TESTNET_PRIVATE_KEY (disposable testnet only).`;

interface CliOptions {
  help: boolean;
  json: boolean;
  address?: string;
  amount?: string;
  to?: string;
  'receipt-timeout'?: string;
  'poll-interval'?: string;
}

function loadLocalEnv(): void {
  const path = resolve(process.cwd(), '.env.local');
  if (existsSync(path)) {
    process.loadEnvFile(path);
  }
}

function compactDecimal(value: string, maxDecimals = 8): string {
  const negative = value.startsWith('-');
  const unsigned = negative ? value.slice(1) : value;
  const [whole = '0', fraction = ''] = unsigned.split('.');
  const grouped = whole.replace(/\B(?=(\d{3})+(?!\d))/g, ',');
  const trimmed = fraction.slice(0, maxDecimals).replace(/0+$/, '');
  return `${negative ? '-' : ''}${grouped}${trimmed ? `.${trimmed}` : ''}`;
}

function printProgress(event: FlowProgressEvent): void {
  const label = `[${event.flowId}:${event.step}]`;
  const suffix = event.message ? ` ${event.message}` : '';
  console.error(`${label} ${event.status}${suffix}`);
}

function printEgress(event: EgressEvent): void {
  const status = event.status === null ? 'ERR' : String(event.status);
  console.error(`[egress] ${event.route} ${event.method} ${event.host} ${status} ${event.durationMs}ms`);
}

function printFlows(json: boolean): void {
  if (json) {
    console.log(JSON.stringify({ flows: OUTBOUND_FLOW_CATALOG }, null, 2));
    return;
  }
  console.log('Nymlane outbound flow map\n');
  for (const flow of OUTBOUND_FLOW_CATALOG) {
    const reason = flow.reason ? `\n    clearnet reason: ${flow.reason}` : '';
    console.log(
      `  ${flow.route.toUpperCase().padEnd(8)} ${flow.id} (${flow.kind})\n` +
        `    ${flow.summary}${reason}`,
    );
  }
}

async function saveEvidence(evidence: Record<string, unknown>): Promise<string | null> {
  if (process.env.NYMLANE_NO_EVIDENCE === '1') return null;
  const dir = resolve(process.cwd(), 'evidence');
  await mkdir(dir, { recursive: true });
  const path = resolve(dir, `run-${String(evidence.flow ?? 'command')}-${Date.now()}.json`);
  await writeFile(path, JSON.stringify(evidence, null, 2));
  return path;
}

async function runShieldedFlow(
  flowId: string,
  options: CliOptions,
  execute: (runtime: ShieldedRuntime) => Promise<Record<string, unknown>>,
): Promise<number> {
  const startedAt = new Date().toISOString();
  const runtime = new ShieldedRuntime({
    onEgress: options.json ? undefined : printEgress,
  });
  let result: Record<string, unknown> | null = null;
  let failure: string | null = null;
  let exitCode = 0;
  let evidencePath: string | null = null;

  try {
    console.error(`[tunnel] starting Nym mixnet tunnel for ${flowId}…`);
    const t0 = performance.now();
    await runtime.start();
    const snapshot = runtime.transport.snapshot();
    console.error(
      `[tunnel] ready in ${Math.round(performance.now() - t0)}ms; hosts=${[...runtime.monitor.tunnelHosts].join(', ') || '(none)'}; guard installed`,
    );
    result = await execute(runtime);
    runtime.assertClean();
  } catch (error) {
    failure = error instanceof Error ? error.message : String(error);
    exitCode = 1;
    console.error(`[failed] ${failure}`);
  } finally {
    const snapshot = runtime.snapshot();
    try {
      await runtime.close();
    } catch {
      // Closing errors should not hide the flow result.
    }
    evidencePath = await saveEvidence({
      flow: flowId,
      startedAt,
      finishedAt: new Date().toISOString(),
      node: process.versions.node,
      ok: failure === null,
      failure,
      options: {
        address: options.address,
        amount: options.amount,
        to: options.to,
      },
      result,
      route: snapshot,
    });
  }

  if (result && failure === null) {
    if (options.json) {
      console.log(
        JSON.stringify(
          {
            ok: true,
            result,
            tunnelSetupMs: runtime.transport.snapshot().setupMs,
            tunnelHosts: [...runtime.monitor.tunnelHosts],
            guard: {
              blockedAttempts: runtime.blockedAttempts.length,
              bypassConnections: runtime.monitor.violations.length,
            },
            evidencePath,
          },
          null,
          2,
        ),
      );
    } else {
      printHumanResult(flowId, result, runtime, evidencePath);
    }
  } else if (options.json) {
    console.log(JSON.stringify({ ok: false, failure, evidencePath }, null, 2));
  }

  return exitCode;
}

function printHumanResult(
  flowId: string,
  result: Record<string, unknown>,
  runtime: ShieldedRuntime,
  evidencePath: string | null,
): void {
  const stats = {
    requests: runtime.events.length,
    mixnetMs: runtime.events.reduce((sum, event) => sum + event.durationMs, 0),
    setupMs: runtime.transport.snapshot().setupMs,
    appConnections: runtime.monitor.appConnections().length,
    violations: runtime.monitor.violations.length,
    blockedAttempts: runtime.blockedAttempts.length,
  };

  if (flowId === 'balance-sync') {
    const r = result as unknown as Awaited<ReturnType<typeof runBalanceSync>>;
    console.log(`\nNymlane · ${r.flowId} · mixnet`);
    console.log(`Address  ${r.address}`);
    console.log(`Chain    ${r.chain} (${r.chainId}) · block ${r.blockNumber} · nonce ${r.nonce}`);
    console.log(`BNB      ${compactDecimal(r.native.formatted)}`);
    for (const token of r.tokens) {
      console.log(`${token.symbol.padEnd(8)} ${compactDecimal(token.formatted)}`);
    }
  } else if (flowId === 'agent-quote') {
    const r = result as unknown as Awaited<ReturnType<typeof runAgentQuote>>;
    console.log(`\nNymlane · ${r.flowId} · mixnet`);
    console.log(`Chain    ${r.chain} (${r.chainId}) · block ${r.blockNumber}`);
    console.log(`Gas      ${compactDecimal(r.gasPriceGwei, 6)} gwei`);
    for (const quote of r.quotes) {
      console.log(
        `${quote.pair.padEnd(9)} ${quote.amountInFormatted} BNB -> ${compactDecimal(quote.amountOutFormatted)} ${quote.tokenOut.symbol}`,
      );
    }
    if (r.spotPriceUsd) {
      console.log(`BNB/USD  $${compactDecimal(String(r.spotPriceUsd.priceUsd), 2)} (DeFiLlama)`);
    }
  } else if (flowId === 'opbnb-sync') {
    const r = result as unknown as Awaited<ReturnType<typeof runOpbnbSync>>;
    console.log(`\nNymlane · ${r.flowId} · mixnet`);
    console.log(`Address  ${r.address}`);
    console.log(`Chain    ${r.chain} (${r.chainId}) · block ${r.blockNumber}`);
    console.log(`Gas      ${compactDecimal(r.gasPriceGwei, 6)} gwei`);
    console.log(`BNB      ${compactDecimal(r.native.formatted)}`);
    console.log(`WBNB     ${compactDecimal(r.wbnb.formatted)}`);
    console.log(`Multicall3 ${r.multicall3}${r.multicall3Verified ? ' (verified)' : ''}`);
  } else if (flowId === 'testnet-wbnb-wrap') {
    const r = result as unknown as Awaited<ReturnType<typeof runTestnetWbnbWrap>>;
    console.log(`\nNymlane · ${r.flowId} · mixnet`);
    console.log(`Status   ${r.status}`);
    console.log(`Tx       ${r.transactionHash}`);
    console.log(`Block    ${r.blockNumber} · nonce ${r.nonce} · polls ${r.polls} · broadcast ${r.broadcast}`);
    console.log(`Call     ${r.contract}.${r.method} from ${r.from}`);
    console.log(`Wrapped  ${r.value.formatted} ${r.value.symbol}`);
    console.log(`WBNB     ${compactDecimal(r.wbnbBefore.formatted)} -> ${compactDecimal(r.wbnbAfter.formatted)} (+${r.wbnbDelta.formatted})`);
    console.log(`Deposit  ${r.depositEventVerified ? 'event verified' : 'event missing'}`);
    console.log(
      `Fee      ${r.fee.formatted} ${r.fee.symbol} (${r.gasUsed} gas @ ${compactDecimal(r.effectiveGasPriceGwei, 6)} gwei)`,
    );
    console.log(`Explorer ${r.explorerUrl}`);
  } else if (flowId === 'tri-transport') {
    const r = result as unknown as TriTransportResult;
    console.log(`\nNymlane · tri-transport · mixnet`);
    for (const item of r.mixDns) {
      console.log(
        `mix-dns  ${item.hostname} -> ${item.ok ? item.resolvedIp : 'FAILED'} (${item.durationMs}ms)`,
      );
    }
    const ws = r.mixWebSocket;
    console.log(`mix-ws   ${ws.url} · ${ws.heads.length} head(s) in ${ws.durationMs}ms`);
    for (const head of ws.heads) {
      console.log(`         block ${head.blockNumber} ${head.blockHash}`);
    }
  } else if (flowId === 'testnet-transfer') {
    const r = result as unknown as Awaited<ReturnType<typeof runTestnetTransfer>>;
    console.log(`\nNymlane · ${r.flowId} · mixnet`);
    console.log(`Status   ${r.status}`);
    console.log(`Tx       ${r.transactionHash}`);
    console.log(`Block    ${r.blockNumber} · nonce ${r.nonce} · polls ${r.polls} · broadcast ${r.broadcast}`);
    console.log(`From     ${r.from}`);
    console.log(`To       ${r.to}`);
    console.log(`Value    ${r.value.formatted} ${r.value.symbol}`);
    console.log(
      `Fee      ${r.fee.formatted} ${r.fee.symbol} (${r.gasUsed} gas @ ${compactDecimal(r.effectiveGasPriceGwei, 6)} gwei)`,
    );
    console.log(`Explorer ${r.explorerUrl}`);
  } else {
    console.log(JSON.stringify(result, null, 2));
  }

  console.log(
    `\nRoute    mixnet only · ${stats.requests} request(s) · ${stats.mixnetMs}ms in request(s) · tunnel ready in ${stats.setupMs}ms`,
  );
  console.log(
    `Guard    app-phase native connections ${stats.appConnections} · bypass violations ${stats.violations} · blocked direct attempts ${stats.blockedAttempts}`,
  );
  if (evidencePath) console.log(`Evidence ${evidencePath}`);
  console.log('');
}

interface TriTransportResult {
  mixDns: Awaited<ReturnType<typeof runMixDnsCheck>>;
  mixWebSocket: Awaited<ReturnType<typeof runMixWebSocketNewHeads>>;
}

/** Shared by testnet writes: positive receipt budget and non-negative poll spacing, or an error. */
function receiptOptions(options: CliOptions): { receiptTimeoutMs?: number; pollIntervalMs?: number } | string {
  const receiptTimeoutMs = options['receipt-timeout'] ? Number(options['receipt-timeout']) : undefined;
  const pollIntervalMs = options['poll-interval'] ? Number(options['poll-interval']) : undefined;
  if (receiptTimeoutMs !== undefined && (!Number.isFinite(receiptTimeoutMs) || receiptTimeoutMs <= 0)) {
    return '--receipt-timeout must be a positive number of milliseconds';
  }
  if (pollIntervalMs !== undefined && (!Number.isFinite(pollIntervalMs) || pollIntervalMs < 0)) {
    return '--poll-interval must be a non-negative number of milliseconds';
  }
  return { receiptTimeoutMs, pollIntervalMs };
}

async function main(): Promise<number> {
  const parsed = parseArgs({
    args: process.argv.slice(2),
    allowPositionals: true,
    strict: true,
    options: {
      help: { type: 'boolean', short: 'h', default: false },
      json: { type: 'boolean', default: false },
      address: { type: 'string' },
      amount: { type: 'string' },
      to: { type: 'string' },
      'receipt-timeout': { type: 'string' },
      'poll-interval': { type: 'string' },
    },
  });
  const options = parsed.values as CliOptions;
  const command = parsed.positionals[0];

  if (options.help || !command) {
    console.log(HELP);
    return command || options.help ? 0 : 1;
  }

  loadLocalEnv();

  switch (command) {
    case 'flows':
      printFlows(options.json);
      return 0;
    case 'balance-sync': {
      if (!options.address) {
        console.error('balance-sync requires --address <0x...>');
        return 1;
      }
      if (!userFlowById('balance-sync')) return 1;
      return runShieldedFlow('balance-sync', options, async (runtime) => {
        const result = await runBalanceSync(
          { address: options.address as Address },
          { transport: runtime.transport, progress: options.json ? undefined : printProgress },
        );
        return result as unknown as Record<string, unknown>;
      });
    }
    case 'agent-quote':
      return runShieldedFlow('agent-quote', options, async (runtime) => {
        const result = await runAgentQuote(
          { amountBnb: options.amount },
          { transport: runtime.transport, progress: options.json ? undefined : printProgress },
        );
        return result as unknown as Record<string, unknown>;
      });
    case 'opbnb-sync': {
      if (!options.address) {
        console.error('opbnb-sync requires --address <0x...>');
        return 1;
      }
      return runShieldedFlow('opbnb-sync', options, async (runtime) => {
        const result = await runOpbnbSync(
          { address: options.address as Address },
          { transport: runtime.transport, progress: options.json ? undefined : printProgress },
        );
        return result as unknown as Record<string, unknown>;
      });
    }
    case 'testnet-transfer':
    case 'testnet-wbnb-wrap': {
      const privateKey = process.env.NYMLANE_TESTNET_PRIVATE_KEY;
      if (!privateKey) {
        console.error(
          'NYMLANE_TESTNET_PRIVATE_KEY is not set. Generate a disposable BSC testnet key and put it in .env.local.',
        );
        return 1;
      }
      const receipt = receiptOptions(options);
      if (typeof receipt === 'string') {
        console.error(receipt);
        return 1;
      }
      const progress = options.json ? undefined : printProgress;
      if (command === 'testnet-wbnb-wrap') {
        return runShieldedFlow('testnet-wbnb-wrap', options, async (runtime) => {
          const result = await runTestnetWbnbWrap(
            { privateKey: privateKey as Hex, amountTbnb: options.amount, ...receipt },
            { transport: runtime.transport, progress },
          );
          return result as unknown as Record<string, unknown>;
        });
      }
      const to = options.to ?? process.env.NYMLANE_TESTNET_RECIPIENT;
      return runShieldedFlow('testnet-transfer', options, async (runtime) => {
        const result = await runTestnetTransfer(
          {
            privateKey: privateKey as Hex,
            to: to as Address | undefined,
            amountTbnb: options.amount,
            ...receipt,
          },
          { transport: runtime.transport, progress },
        );
        return result as unknown as Record<string, unknown>;
      });
    }
    case 'tri-transport':
      return runShieldedFlow('tri-transport', options, async () => {
        const mixDns = await runMixDnsCheck(TRI_DNS_HOSTS);
        const mixWebSocket = await runMixWebSocketNewHeads(TRI_WSS_URL, 2);
        const failed = [
          ...mixDns.filter((item) => !item.ok).map((item) => `mix-dns ${item.hostname}: ${item.error}`),
          ...(mixWebSocket.ok ? [] : [`mix-websocket ${mixWebSocket.url}: ${mixWebSocket.error}`]),
        ];
        // No clearnet retry: a failed check fails the command.
        if (failed.length > 0) throw new Error(`tri-transport check failed: ${failed.join('; ')}`);
        const result: TriTransportResult = { mixDns, mixWebSocket };
        return result as unknown as Record<string, unknown>;
      });
    default:
      console.error(`Unknown command: ${command}\n`);
      console.log(HELP);
      return 1;
  }
}

main()
  .then((code) => process.exit(code))
  .catch((error) => {
    console.error(error instanceof Error ? error.stack ?? error.message : String(error));
    process.exit(1);
  });
