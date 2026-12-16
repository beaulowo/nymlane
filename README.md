# Nymlane

**Private network lane for BNB Chain wallets and agents.** Every RPC call, quote request, and signed transaction leaves through the Nym mixnet, or it does not leave at all.

Track: **Nym — Network Privacy for Wallets, Apps and Agents** (BNB Privacy Hackathon).

**Live demo:** https://nymlane.0x39.tech (run a flow through a Nym client in your own browser, try to bypass it, and read the routing report)

On the live site, `testnet-transfer` sends a real BSC testnet transaction from a demo-only wallet, at most once every 10 minutes across all visitors. The wallet sends 0.00005 tBNB to itself, so each run costs only gas.

Nymlane is a TypeScript runtime and CLI that moves BNB Chain traffic through `@nymproject/mix-fetch` so the RPC provider cannot link a wallet's requests to the user's IP. The same flows also run in the browser, through a Nym client in a Web Worker, so a visitor's IP is hidden without installing anything. It is **fail-closed**: there is no clearnet fallback, independent diagnostics watch every new TCP socket, and every flow produces timestamped evidence for a routing report.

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
npm run verify                       # typecheck + 46 unit tests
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

`src/server.ts` starts one long-lived `ShieldedRuntime`, then serves `web/` and the routing report. `POST /api/run` streams each flow's mixnet requests as NDJSON; `GET /api/status` reports tunnel and guard state. The browser-to-dashboard leg is clearnet (listed in the flow map); the server-to-BSC leg is mixnet only. Testnet transfers are spaced globally (`NYMLANE_TRANSFER_COOLDOWN_MS`, default 10 minutes) to save faucet funds. An idle Nym tunnel stalls within a few minutes, so the server sends one `eth_blockNumber` probe through the mixnet every 30 seconds while idle and opens the runner only after a warm-up probe succeeds. After three failed probes, or when the tunnel reports `failed`, it exits with code 75 because the Nym WASM client allows one tunnel per process. Run it under a supervisor (the hosted copy uses a systemd service with `Restart=always`). Opened as a static page without the server, the dashboard shows the recorded report and disables live runs.

## Browser mode

```bash
npm run build:browser   # bundles src/browser/ into web/browser/ (18.5 MB, 4 MB Brotli)
npm run serve
```

The dashboard's default mode runs `balance-sync` and `agent-quote` in the visitor's browser. `src/browser/runtime.ts` loads the Nym client (smolmix-wasm in a Web Worker) only when a run starts, then runs the same flow code as the server, so the BNB RPC provider sees a Nym exit instead of the visitor. `testnet-transfer` stays on the server because it signs with a server-held testnet key.

The browser opens a WebSocket to a Nym entry gateway, usually on port 9000 or 9001. Networks that only allow ports 80 and 443 block it; choose "On the Nymlane server" there, which runs the same flow through the server's Nym client. A gateway can also accept the browser while its exit never answers. The runtime checks the exit with one `eth_chainId` right after connecting, and the dashboard then reloads the page for a new route and reruns the flow, at most twice, still only through the mixnet.

Four layers keep the browser from reaching BNB directly:

1. **Content-Security-Policy** (`src/browser/policy.ts`, sent by the server): `connect-src` allows the site itself, `https://validator.nymtech.net` and `wss:` only. The Nym worker is a `blob:` worker and inherits the policy.
2. **Page lockdown:** after the worker starts, the page adds `connect-src 'self'`. Policies intersect, so the page loses everything else while the worker keeps what it needs.
3. **Page guard** (`src/browser/page-guard.ts`): cross-origin `fetch`, `XMLHttpRequest`, `WebSocket`, `EventSource` and `sendBeacon` throw.
4. **Worker shim** (`src/browser/worker-shim.ts`): runs before the Nym client inside its worker, records every connection and refuses HTTP(S) outside the Nym API.

**Try to bypass** on the dashboard calls each of the five APIs against a BNB RPC host, first through the guard and then through the untouched native API, and shows that the guard and the CSP each refused. **Compare IPs** shows the address the site sees for you next to the address `api.ipify.org` sees through your browser's tunnel.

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

Browser mode has its own evidence, added to the report as Part 5. `scripts/browser-evidence.ts` drives headless Chrome against a running dashboard and records every connection the browser process opens from outside the page (Chrome DevTools Protocol), so the result does not depend on Nymlane's own accounting:

```bash
npm run browser-evidence -- --url http://127.0.0.1:8799/ --runs 3
npm run report
```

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
    inputs.ts           amount validation shared by server and browser
  browser/
    runtime.ts          browser build: Nym worker, same flows, bypass probes, IP comparison
    policy.ts           CSP shared by the server header, page lockdown and worker shim
    page-guard.ts       page-side guard for fetch, XHR, WebSocket, EventSource, sendBeacon
    worker-shim.ts      code prepended to the Nym worker: records and filters its connections
  cli.ts                nymlane CLI
  server.ts             dashboard: server-mode runs, static files, CSP header
scripts/
  benchmark.ts          four-phase routing benchmark → evidence JSON
  browser-evidence.ts   headless Chrome run of browser mode, connections recorded via CDP
  build-browser.ts      esbuild bundle of src/browser/ + Brotli copy
  build-report.ts       evidence → masks IPs → routing-report.md + routing-report.json
tests/                  url, rpc, egress guard, flows, registry, browser policy (vitest)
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
- Browser mode: the CSP keeps `wss:` open for the Nym worker because entry gateways are ordinary nodes on arbitrary hosts. The worker shim records any WebSocket it opens, and the flows never open a BNB one. The site sees the visitor's IP when it serves the page. Browser extensions and the browser's own background traffic are outside any page's control.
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
