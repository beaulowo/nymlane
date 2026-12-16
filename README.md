# Nymlane

**Private network lane for BNB Chain wallets and agents.** Every RPC call, quote request, and signed transaction leaves through the Nym mixnet, or it does not leave at all.

Track: **Nym — Network Privacy for Wallets, Apps and Agents** (BNB Privacy Hackathon).

**Live demo:** https://nymlane.0x39.tech (run a flow through the mixnet and read the routing report)

Nymlane is a local-first TypeScript runtime and CLI that moves BNB Chain traffic through `@nymproject/mix-fetch` so the RPC provider cannot link a wallet's requests to the user's IP. It is **fail-closed**: there is no clearnet fallback, independent diagnostics watch every new TCP socket, and every flow produces timestamped evidence for a routing report.

## The three flows

| Flow | Chain | What it does | Mixnet round trips |
| --- | --- | --- | --- |
| `balance-sync` | BSC mainnet (56), read-only | One JSON-RPC batch: block, BNB balance, nonce, and WBNB/USDT/CAKE `balanceOf` | 1 |
| `agent-quote` | BSC mainnet (56), read-only | One JSON-RPC batch: block, gas price, and PancakeSwap V2 Router `getAmountsOut` for BNB→USDT and BNB→CAKE | 1 |
| `testnet-transfer` | BSC testnet (97), write | Preflight batch → local legacy signing → `eth_sendRawTransaction` → receipt verification, reconciling ambiguous broadcasts only by local tx hash | 3+ |

Read-only on mainnet, always. The only write flow is on BSC testnet with a disposable, testnet-only key and no mainnet funds.

## Quick start

Requires **Node.js 22.17+, 24.2+, or 25+** (Node 23/22.17/24.2 introduced full `net.client.socket` coverage that the bypass check relies on). Developed on Node 26.13.1.

```bash
npm install
npm run verify                       # typecheck + 38 unit tests
npm run cli -- balance-sync --address 0x000000000000000000000000000000000000dEaD
npm run cli -- agent-quote --amount 1
```

For `testnet-transfer`, create `.env.local` (gitignored, mode 0600) with a **new, disposable BSC testnet-only** key and a recipient:

```bash
NYMLANE_TESTNET_PRIVATE_KEY=0x...
NYMLANE_TESTNET_RECIPIENT=0x...
```

Then fund the sender address with testnet tBNB from a faucet and run:

```bash
npm run cli -- testnet-transfer --to 0x... --amount 0.00005
```

Every shielded command prints the flow result, request count, tunnel setup time, and guard status, and saves raw evidence under `evidence/` (gitignored). Add `--json` for machine-readable output.

## Dashboard

```bash
npm run serve        # http://127.0.0.1:8799, set PORT/HOST to change
```

`src/server.ts` starts one long-lived `ShieldedRuntime`, then serves `web/` and the routing report. `POST /api/run` streams each flow's mixnet requests as NDJSON; `GET /api/status` reports tunnel and guard state. The browser-to-dashboard leg is clearnet (listed in the flow map); the server-to-BSC leg is mixnet only. Testnet transfers are spaced globally (`NYMLANE_TRANSFER_COOLDOWN_MS`, default 10 minutes) to save faucet funds. An idle Nym tunnel stalls within a few minutes, so the server sends one `eth_blockNumber` probe through the mixnet every 30 seconds while idle and opens the runner only after a warm-up probe succeeds. After three failed probes, or when the tunnel reports `failed`, it exits with code 75 because the Nym WASM client allows one tunnel per process. Run it under a supervisor (the hosted copy uses a systemd user service with `Restart=always`). Opened as a static page without the server, the dashboard shows the recorded report and disables live runs.

## Reproduce the routing report

```bash
npm run benchmark -- --runs 5                        # direct baseline, then shielded runtime
npm run report -- --evidence evidence/benchmark-<ts>.json
```

`scripts/benchmark.ts` runs four phases in order:

1. **baseline** — `DirectTransport` only: source-IP echo and every flow over clearnet.
2. **setup** — one `ShieldedRuntime` starts the Nym tunnel; setup time is timed separately.
3. **app** — bypass self-test in the app phase, then the same flows through the mixnet only.
4. **report** — `scripts/build-report.ts` turns the evidence into the four-part Nym Routing Report: outbound flows, source-IP check, bypass check, latency (plus flow outputs and limits).

The report is written to [`reports/routing-report.md`](reports/routing-report.md) and [`reports/routing-report.json`](reports/routing-report.json). Real echo IPs are withheld; the public report shows documentation ranges assigned by path, while raw evidence stays local and gitignored.

## Architecture

```
src/
  core/
    runtime.ts          ShieldedRuntime: monitor → tunnel setup → freeze tunnel hosts → guard
    mix-transport.ts    MixTransport: the only transport flows receive (mixFetch, HTTPS-only)
    direct-transport.ts DirectTransport: benchmark-only clearnet baseline, never exposed to flows
    egress-guard.ts     installEgressGuard + BypassMonitor (net.client.socket diagnostics)
    registry.ts         outbound flow registry: mixnet/clearnet, destinations, reasons
    url.ts / types.ts / errors.ts
  bnb/
    chains.ts           BSC mainnet 56, BSC testnet 97, BEP-20 addresses, PancakeSwap V2 Router
    rpc.ts              BnbRpcClient: JSON-RPC batching over a Transport, id-based mapping
    flows/              balance-sync.ts, agent-quote.ts, testnet-transfer.ts
  cli.ts                nymlane CLI
scripts/
  benchmark.ts          four-phase routing benchmark → evidence JSON
  build-report.ts       evidence → masks IPs → routing-report.md + routing-report.json
tests/                  url, rpc, egress guard, flows, registry (vitest)
docs/product-brief.md   Day 2 decision record: product, flows, outbound map, guard, risks
```

### Fail-closed routing

- `ShieldedRuntime` starts the `net.client.socket` monitor **before** tunnel setup, then starts the mixnet tunnel.
- On success it freezes hosts contacted during setup (Nym API topology bootstrap and the entry gateway) as the only allowed native destinations and installs the egress guard for the `app` phase.
- The guard wraps `globalThis.fetch`, `http.request/get`, `https.request/get`, `net.connect`, `net.createConnection`, `tls.connect`, `globalThis.WebSocket`, and `dgram.createSocket`. Any destination outside the tunnel allowlist throws `BypassBlockedError` before the API runs.
- After every flow `assertClean()` fails the run if any app-phase native TCP connection opened outside the tunnel hosts.
- A `mixnet` failure never falls back to clearnet. A timed-out `eth_sendRawTransaction` is never rebroadcast blindly; the flow computes the tx hash locally and reconciles with `eth_getTransactionByHash` / `eth_getTransactionReceipt`.

### Honest limits

- This is **application-level** enforcement and detection, not a kernel firewall. Native addons, child processes, or raw syscalls are outside its reach and need deployment-level controls.
- `net.client.socket` reports new TCP connections only, not UDP/QUIC, DNS lookups, or reused keep-alive sockets. The monitor is detection-only; the in-process guard is the enforcement.
- The mixnet hides the user's IP from the destination. The destination still sees request payloads (addresses, quotes, signed transactions) and timing; the exit gateway sees destination hostnames while TLS protects payloads.
- Nym's own bootstrap (`https://validator.nymtech.net`) and entry-gateway WebSocket are clearnet by design; both are listed with reasons in the outbound registry and the report.
- Not post-quantum. Nym's Sphinx packets and the RPC endpoints' TLS use classical elliptic-curve key exchange, so traffic recorded today could be decrypted by a future quantum computer. BSC's ECDSA signatures are classical too; the risk there is forgery, not decryption.
- On-chain address privacy is out of scope for this track, as are MEV-sensitive swaps, grid trading, bulk uploads, and B402 merchant-to-facilitator traffic.

## Configuration

| Variable | Purpose |
| --- | --- |
| `NYMLANE_TESTNET_PRIVATE_KEY` | Disposable BSC testnet-only key for `testnet-transfer` and benchmarks. Never a mainnet key. Lives in `.env.local` (gitignored, 0600). |
| `NYMLANE_TESTNET_RECIPIENT` | Optional recipient; self-transfer when unset. |
| `NYMLANE_NO_EVIDENCE=1` | Skip writing a run evidence file. |

No API keys, analytics, or third-party RPC credentials are used. Flows talk directly to public BSC RPC endpoints over the mixnet:

- BSC mainnet: `https://bsc-dataseed.bnbchain.org`
- BSC testnet: `https://data-seed-prebsc-2-s1.bnbchain.org:8545`

## License

MIT. Bundled IBM Plex fonts in `web/fonts/` are licensed under the [SIL Open Font License 1.1](web/fonts/OFL.txt).
