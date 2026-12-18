# Nymlane

[![CI](https://github.com/beaulowo/nymlane/actions/workflows/ci.yml/badge.svg)](https://github.com/beaulowo/nymlane/actions/workflows/ci.yml)

**Private network lane for BNB Chain wallets and agents.** Every RPC call, quote request, and signed transaction leaves through the Nym mixnet, or it does not leave at all.

Track: **Nym — Network Privacy for Wallets, Apps and Agents** (BNB Privacy Hackathon).

**Live demo:** https://nymlane.0x39.tech (run a flow through a Nym client in your own browser, try to bypass it, and read the routing report)

On the live site, `testnet-transfer` sends a real BSC testnet transaction from a demo-only wallet, at most once every 10 minutes across all visitors. The wallet sends 0.00005 tBNB to itself, so each run costs only gas.

Nymlane is a TypeScript runtime and CLI that moves BNB Chain traffic through `@nymproject/mix-fetch` so the RPC provider cannot link a wallet's requests to the user's IP. The same flows also run in the browser, through a Nym client in a Web Worker, so a visitor's IP is hidden without installing anything. It is **fail-closed**: there is no clearnet fallback, independent diagnostics watch every new TCP socket, and every flow produces timestamped evidence for a routing report.

![Nymlane v0.3.0 live routing report dashboard](docs/dashboard-v0.3.png)

## For judges: verify in 3 minutes

| What | Where | What to check |
| --- | --- | --- |
| Live dashboard | https://nymlane.0x39.tech | Run a flow through a Nym client in your own browser, then **Try to bypass** and **Compare IPs** |
| Web wallet | https://nymlane.0x39.tech/wallet.html | Disposable BSC testnet wallet: balance, send and mainnet view, all over Nym |
| Chrome MV3 extension | [latest release](https://github.com/beaulowo/nymlane/releases/latest) | EIP-6963 provider for dApps, testnet balance and transfers over Nym |
| Routing report | [`reports/routing-report.md`](reports/routing-report.md) | Outbound flow map, source IP check with Nym directory exit match, bypass self-test with a negative control, latency |
| Drop-in `viem` transport | Snippet below | Any viem client reads BSC or opBNB through Nym |
| Live BSC Testnet txs | [`0xb2d3…818b`](https://testnet.bscscan.com/tx/0xb2d35b58cb9e4a7a85287d22b5e6b2916325826927772d2ce80b5eec34ec818b) · [`0xe77a…ef7c`](https://testnet.bscscan.com/tx/0xe77aafb00f967e0f59b77bdb183bd45bcdb6a1171d75b9cab1cb7ffe0899ef7c) | Mixnet-broadcast tBNB transfer & `WBNB.deposit()` (`Deposit` event + balance delta verified) |
| Local check | `npm ci && npm run verify` | Typecheck and 143 unit tests (also run in CI) |

```js
import { createPublicClient } from 'viem'
import { bsc } from 'viem/chains'
import { createNymlane, createNymlaneViemTransport } from 'nymlane'
const nym = await createNymlane()
const client = createPublicClient({ chain: bsc, transport: createNymlaneViemTransport(nym) })
```

## First balance through a warm Nym gateway

Run `npm run fast:local` after `npm ci`. Wait for the local wallet server to start, then open [the relay wallet](http://127.0.0.1:8810/wallet.html) or load `dist/nymlane-fast-extension` unpacked in Chrome. This is a separate extension with its own session. Back up any funded test account before changing extensions. The original builds continue to run the Nym client entirely on-device.

The local launcher starts three loopback processes. Port 8811 receives [Oblivious HTTP](https://www.rfc-editor.org/rfc/rfc9458) envelopes. Port 8812 decrypts them and runs a fixed BSC testnet balance batch through a preconnected Nym tunnel. The wallet on port 8810 starts after the gateway verifies chain 97. Startup cost moves to the service. Each address lookup still waits for a live mixnet result. No cached or assumed zero is used for a new wallet.

Only testnet balance reads take this path. Refresh, foreground polling and the extension's post-confirmation read use the same code. A failed relay read switches subsequent reads to the local Nym client for 60 seconds. There is no direct BSC fallback. Mainnet views, quotes and transaction submission still open the browser's Nym tunnel on demand. Private keys and signing stay on the device. The session report records the relay request separately from locally observed Nym connections.

**Trust boundary.** The relay sees the IP and encrypted payload. The gateway sees the address and can link repeated reads or misreport a balance. The two processes in this demo share one machine and operator. For privacy separation, use independent operators, authenticated HTTPS endpoints and a trusted build with the gateway public key pinned. Timing correlation and operator collusion are outside this protection. The browser cannot independently verify the gateway's upstream route. The gateway applies the project's outbound guard and allows only testnet read methods.

For independent deployments run `npm run fast:gateway` with `KEY_FILE` outside any web root and `PORT` (default 8788). Run `npm run fast:relay` separately with `GATEWAY_URL=https://gateway.example/ohttp` and `PORT` (default 8787). Both bind to loopback behind HTTPS reverse proxies. Restrict gateway ingress to the relay, disable request logging, limit traffic and restart the gateway on exit 75. Never share the private seed. Give only the generated `.public` file to the wallet builder. Set `NYMLANE_PUBLIC_CONFIG` to its path and `NYMLANE_RELAY_URL=https://relay.example/ohttp` for both builds and the web server. Rebuild after key rotation.

Run `npm run fast:check` against the local stack for Chrome network and refresh checks. Run `npm run cold-check -- dist/nymlane-fast-extension 5 --relay` for five new Chromium profiles. It rejects local fallback results. These checks use disposable accounts and never send funds.

## Chrome extension

1. Run `npm ci` and `npm run build:extension`. Load `dist/nymlane-extension` as an unpacked extension in Developer mode at `chrome://extensions`. The same files are in `dist/nymlane-extension.zip`. To skip the build, download `nymlane-extension-v0.3.0.zip` from the [latest release](https://github.com/beaulowo/nymlane/releases/latest), unzip it and load the folder.
2. Open Nymlane from the Chrome toolbar (Chrome 116+). The popup and expanded tab share a temporary testnet account. An offscreen document keeps the Nym worker running when the popup closes. The key lives in memory in Chrome session storage. **Back up before funding, restarting Chrome, disabling, updating or reloading the extension.** Use disposable testnet accounts only. Restore opens in a full tab for file selection.
3. Run `npm run build:browser` and `npm run serve`, open [the sample dApp](http://127.0.0.1:8799/connect.html) and select **Connect Nymlane**. Check the requesting origin in the separate approval window. Closing it rejects the request. Check a balance and sign a one-time message. The dApp verifies the signature locally. No funds are required.
4. Use **Disconnect sites** to clear approvals. Each connection is scoped to a single document. Navigation or a new tab needs a new grant.

The Manifest V3 extension runs an EIP-6963 provider and an isolated message bridge on top-level HTTPS pages and HTTP localhost/127.0.0.1. It leaves an existing `window.ethereum` in place. It supports account discovery, chain ID 97, the connected account's latest tBNB balance, readable UTF-8 `personal_sign` messages up to 512 bytes and simple native testnet transfers with fee review. Arbitrary calldata, typed data, raw signing and mainnet signing are out of scope. A message signature is public to the requesting site and may be usable outside the testnet. Reject untrusted requests.

The extension starts a Nym route and one testnet balance read at installation and Chrome startup. A visible testnet wallet checks again four seconds after each read and on return to the view. A confirmed transfer triggers an immediate read, including when the popup has closed. Cached amounts are last known values while a refresh is pending. Incoming changes require a completed RPC response. A slow exit adds latency. Hidden views do not poll addresses.

The worker fetches public Nym topology data in parallel during startup. A slow first testnet balance read can start a spare Nym connection after nine seconds. The spare receives no wallet address until the original request has failed or timed out and its route has been closed. Transfer requests are never replayed.

After building the extension, `npm run cold-check` measures three fresh Chromium launches through the first verified BSC testnet balance. It includes startup work before the popup loads and reports failed attempts separately. Each profile has a new disposable account. The measurement requires a live Nym route.

`npm run balance-check` tests incoming and outgoing balance changes in a temporary, simulated extension without sending funds.

Only wallet RPCs go through Nym. Visiting a dApp still exposes ordinary site traffic to that site. The extension packages the Nym worker locally. `npm run extension-check -- http://127.0.0.1:8799` uses a fresh Playwright Chromium profile to check toolbar reopening, account continuity, discovery, approvals, signature verification, real balance, network refusal and disconnect without sending a transaction.

## Wallet and browser SDK

Run `npm ci`, `npm run build:browser` and `npm run serve`, then open [the wallet](http://127.0.0.1:8799/wallet.html) in Chrome. The dashboard also links to it. This standalone wallet is for disposable testnet accounts only. It does not inject a provider into other sites.

1. The wallet creates a fresh key in the tab. Use **Back up** before funding. Keep the encrypted JSON and its password separately. **Manage wallet** restores Nymlane backups. Reload or tab closure loses the in-memory key. **Retry** replaces only the network frame. The signer and address stay in memory. A failed lookup displays Unavailable or marks the last known balance. A displayed zero comes from BSC.
2. **Receive** shows the address and a local QR code. With test tokens, use **Send**, review the destination, amount, maximum fee and minimum remaining balance, then approve or cancel. Only chain 97 can be signed. An uncertain broadcast is never automatically repeated. Check the local hash before retrying. The separate funded dashboard demo signs with its own server key.
3. **Mainnet view** starts on the public burn address. Watch another address without its key. **Get quote** reads PancakeSwap V2 on mainnet. Neither action can spend mainnet funds.
4. **Compare IPs** and **Test bypass protection** test this browser. Localhost is not a public-IP baseline. **Export session report** saves per-request route, timing, method, HTTP status, guard counts and check outcomes. It omits keys, payloads, wallet addresses and literal IP comparisons. The five-hop illustration is schematic. The session log is self-reported, separate from the recorded dashboard benchmark.
5. Run `npm run wallet-check -- http://127.0.0.1:8799` with Chrome installed for read-only UI checks. It needs live Nym connectivity. A gateway or exit can time out. Reconnect to request a new route.

The wallet loads the browser entry point built from `src/browser/sdk.ts`. Use the same module from the package on a **dedicated HTTPS page** or localhost:

```js
import { createBrowserNymlane } from 'nymlane/browser'

const wallet = createBrowserNymlane()
await wallet.connect()
const portfolio = await wallet.getBalance('0x000000000000000000000000000000000000dEaD')
const quote = await wallet.getQuote('0.5')
const opbnb = await wallet.getOpbnbBalance('0x000000000000000000000000000000000000dEaD')
const block = await wallet.request({ chain: 'bsc', method: 'eth_blockNumber' })
// viem: createPublicClient({ chain: bsc, transport: wallet.viemTransport('bsc') })
```

`request` and `viemTransport` accept the same RPC method allowlist as the Node.js SDK and run over the browser's Nym client with no direct fallback.

Serve the page with the header in `src/browser/policy.ts` and self-host assets. Browser guards apply to the whole page. Load a single client per tab. The site sees the page load and optional IP comparison, Nym sees topology and gateway traffic, and RPC requests travel through the mixnet. Opening a BscScan link intentionally leaves this protection. Only disposable testnet keys belong here. This prototype has not received an independent security audit.

## Node.js SDK

Use the SDK for read-only BSC mainnet access from Node.js (ESM, Node 22.17.x or later in 22.x, or Node 24.2+). Build the installable tarball from this checkout:

```bash
npm ci
npm pack
# In your own project:
npm install /path/to/nymlane-0.3.0.tgz
```

```js
import { createNymlane } from 'nymlane'

const client = await createNymlane({
  chain: 'bsc',
  onEgress: ({ step, route, status }) => console.log(step, route, status),
})
try {
  const balance = await client.getBalance({
    address: '0x000000000000000000000000000000000000dEaD',
  })
  console.log(balance.native.formatted, balance.tokens)

  const quote = await client.getQuote({ amountBnb: '0.5' })
  console.log(quote.quotes, quote.gasPriceGwei, quote.spotPriceUsd)

  const opbnb = await client.getOpbnbBalance({
    address: '0x000000000000000000000000000000000000dEaD',
  })
  console.log(opbnb.native.formatted, opbnb.wbnb.formatted)

  const block = await client.request({ chain: 'opbnb', method: 'eth_blockNumber' })
  console.log(block)
} finally {
  await client.close()
}
```

- `getBalance({ address })` returns BNB, nonce, WBNB, USDT and CAKE along with the observed block number. Raw balances are decimal strings.
- `getQuote()` defaults to 1 BNB. Pass a positive decimal string up to 100,000 BNB with at most 18 decimal places for both PancakeSwap V2 quotes. It also returns the DeFiLlama BNB/USD price as `spotPriceUsd`, fetched over the mixnet; pass `includeSpotApi: false` to skip it.
- `getOpbnbBalance({ address })` reads opBNB (chain 204): BNB and the predeploy WBNB in one Multicall3 call, with the chain ID checked first.
- `request({ chain, method, params })` sends one JSON-RPC call to `bsc`, `bsc-testnet` or `opbnb` over the mixnet. Methods outside a fixed allowlist (reads, `eth_estimateGas`, `eth_getLogs`, receipts and `eth_sendRawTransaction` for transactions you signed yourself) are refused before anything is sent.
- `createNymlaneViemTransport(client, { chain })`, or `client.viemTransport(chain)`, wraps `request` as a viem transport with retries off, so any viem client or action uses the same route.
- Reuse the client across calls. Startup waits for a Nym tunnel (120 s outer deadline). A failed request rejects without direct retry. If an idle tunnel stalls, close the client and create a fresh one. Closing cancels pending calls and releases the worker.
- Each client owns a Node worker. Only calls through this client use its network guard. The host's fetch, wallet provider and other libraries keep their existing routes. The RPC still receives the queried address or quote parameters. The optional `onEgress` callback reports transport events, not proof of RPC success.
- The Node.js SDK holds no keys and signs nothing. Browser mode and the testnet demo below belong to the dashboard.

## The five flows

| Flow | Chain | What it does | Mixnet round trips |
| --- | --- | --- | --- |
| `balance-sync` | BSC mainnet (56), read-only | One JSON-RPC batch: block, BNB balance, nonce, and WBNB/USDT/CAKE `balanceOf` | 1 |
| `agent-quote` | BSC mainnet (56), read-only | One JSON-RPC batch: block, gas price, and PancakeSwap V2 Router `getAmountsOut` for BNB→USDT and BNB→CAKE, plus the DeFiLlama `coins.llama.fi` BNB/USD price API in parallel | 2, in parallel |
| `opbnb-sync` | opBNB mainnet (204), read-only | One JSON-RPC batch to `opbnb-mainnet-rpc.bnbchain.org`: chain ID, block, gas price, and one Multicall3 `aggregate3` call for BNB and the predeploy WBNB `balanceOf` | 1 |
| `testnet-transfer` | BSC testnet (97), write | Preflight batch → local legacy signing → `eth_sendRawTransaction` → receipt verification, reconciling ambiguous broadcasts only by local tx hash | 3+ |
| `testnet-wbnb-wrap` | BSC testnet (97), contract write | Preflight batch with WBNB balance → local signing of `WBNB.deposit()` → broadcast → receipt with a verified `Deposit` event → WBNB balance delta. Default 0.00001 tBNB, capped at 0.01 | 4+ |

Mainnet flows on BSC and opBNB are read-only, always. The two write flows run on BSC testnet with a disposable, testnet-only key and no mainnet funds.

## Quick start

Requires **Node.js ^22.17.0 or >=24.2.0** (the runtime requires full `net.client.socket` coverage that the bypass check relies on). Developed on Node 26.13.1.

```bash
npm install
npm run verify                       # typecheck + unit tests
npm run cli -- balance-sync --address 0x000000000000000000000000000000000000dEaD
npm run cli -- agent-quote --amount 1
npm run cli -- opbnb-sync --address 0x000000000000000000000000000000000000dEaD
npm run cli -- tri-transport          # mix-dns lookups + live BSC blocks over mix-websocket
```

For `testnet-transfer`, create `.env.local` (gitignored, mode 0600) with a **new, disposable BSC testnet-only** key and a recipient:

```bash
NYMLANE_TESTNET_PRIVATE_KEY=0x...
NYMLANE_TESTNET_RECIPIENT=0x...
```

Then fund the sender address with testnet tBNB from a faucet and run:

```bash
npm run cli -- testnet-transfer --to 0x... --amount 0.00005
npm run cli -- testnet-wbnb-wrap --amount 0.00001
```

Every shielded command prints the flow result, request count, tunnel setup time, and guard status, and saves raw evidence under `evidence/` (gitignored). Add `--json` for machine-readable output.

## Dashboard

```bash
npm run serve        # http://127.0.0.1:8799, set PORT/HOST to change
```

`src/server.ts` starts one long-lived `ShieldedRuntime`, then serves `web/` and the routing report. `POST /api/run` streams each flow's mixnet requests as NDJSON (`balance-sync`, `agent-quote`, `opbnb-sync`, `testnet-transfer`); `GET /api/status` reports tunnel and guard state. `GET /api/exit-node?ip=` matches a mixnet exit address against the public Nym node directory, cached for 5 minutes. The browser sends it the exit address from its own mixnet echo, never its own address, and the server neither logs nor returns it. The browser-to-dashboard leg is clearnet (listed in the flow map); the server-to-BSC leg is mixnet only. Testnet transfers are spaced globally (`NYMLANE_TRANSFER_COOLDOWN_MS`, default 10 minutes) to save faucet funds. An idle Nym tunnel stalls within a few minutes, so the server sends one `eth_blockNumber` probe through the mixnet every 30 seconds while idle and opens the runner only after a warm-up probe succeeds. After three failed probes, or when the tunnel reports `failed`, it exits with code 75 because the Nym WASM client allows one tunnel per process. Run it under a supervisor (the hosted copy uses a systemd service with `Restart=always`). Opened as a static page without the server, the dashboard shows the recorded report and disables live runs.

## Browser mode

```bash
npm run build:browser   # bundles src/browser/ into web/browser/ (18.5 MB, 4 MB Brotli)
npm run serve
```

The dashboard's default mode runs `balance-sync`, `agent-quote` and `opbnb-sync` in the visitor's browser. `src/browser/runtime.ts` loads the Nym client (smolmix-wasm in a Web Worker) only when a run starts, then runs the same flow code as the server, so the BNB RPC and API providers see a Nym exit instead of the visitor. The dashboard transfer signs with its server-held testnet key. The standalone wallet signs locally with its own temporary key.

The browser opens a WebSocket to a Nym entry gateway, usually on port 9000 or 9001. Networks that only allow ports 80 and 443 block it; choose "On the Nymlane server" there, which runs the same flow through the server's Nym client. A gateway can also accept the browser while its exit never answers. The runtime checks the exit with one `eth_chainId` right after connecting, and the dashboard then reloads the page for a new route and reruns the flow, at most twice, still only through the mixnet.

Four layers keep the browser from reaching BNB directly:

1. **Content-Security-Policy** (`src/browser/policy.ts`, sent by the server): `connect-src` allows the site itself, `https://validator.nymtech.net` and `wss:` only. The Nym worker is a `blob:` worker and inherits the policy.
2. **Page lockdown:** after the worker starts, the page adds `connect-src 'self'`. Policies intersect, so the page loses everything else while the worker keeps what it needs.
3. **Page guard** (`src/browser/page-guard.ts`): cross-origin `fetch`, `XMLHttpRequest`, `WebSocket`, `EventSource` and `sendBeacon` throw.
4. **Worker shim** (`src/browser/worker-shim.ts`): runs before the Nym client inside its worker, records every connection and refuses HTTP(S) outside the Nym API. It also pins WebSockets: it loads the registered entry gateways from the Nym directory at `validator.nymtech.net` and refuses any `wss:` target whose host and port are not listed. If the directory cannot be read, the list stays empty and no gateway connection opens.

**Try to bypass** on the dashboard calls each browser egress API against a BNB RPC host, first through the guard and then through the untouched native API, plus a WebSocket to an unregistered host on gateway port 9001, and shows that each was refused. **Compare IPs** shows the browser's mixnet exit IP from `api.ipify.org` and the matched Nym node from the public directory, while keeping the visitor's site-seen clearnet IP `Redacted` in the UI (the server still compares both privately and reports whether they differ).

## Reproduce the routing report

```bash
npm run benchmark -- --runs 5 --self-transfer        # direct baseline, then shielded runtime
npm run report -- --evidence evidence/benchmark-<ts>.json
```

`--self-transfer` sends the testnet transfer back to its own address, `--wrap-amount` sets the WBNB wrap (default 0.00001 tBNB) and `--skip-tri-transport` skips the mix-dns and mix-websocket checks. `scripts/benchmark.ts` runs these phases in order:

1. **baseline** — `DirectTransport` only: source-IP echo and every flow over clearnet.
2. **setup** — one `ShieldedRuntime` starts the Nym tunnel; setup time is timed separately.
3. **app** — bypass self-test, then the same five flows through the mixnet only, then `mix-dns` lookups and a `mix-websocket` `newHeads` subscription to `wss://bsc-rpc.publicnode.com`. App-phase connection and violation counts are recorded here.
4. **negative control** — one raw TCP socket to a local server, opened with `net.connect` captured before the guard existed. The monitor must record it as a violation, proving the detector fires. It is excluded from the counts above.
5. **teardown** — the tunnel closes, then the mixnet exit address is looked up in the public Nym node directory.
6. **report** — `scripts/build-report.ts` turns the evidence into the Nym Routing Report: outbound flows, source-IP check with the directory match, bypass check with the negative control, latency (plus flow outputs, tri-transport checks and limits).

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
    nym-directory.ts    match an exit address against the public Nym node directory
    tri-transport.ts    mix-dns lookups and a mix-websocket newHeads check on the same tunnel
    url.ts / types.ts / errors.ts
  bnb/
    chains.ts           BSC 56, BSC testnet 97, opBNB 204, BEP-20, Multicall3, WBNB, PancakeSwap V2
    rpc.ts              BnbRpcClient: JSON-RPC batching over a Transport, id-based mapping
    flows/              balance-sync, agent-quote, opbnb-sync, testnet-transfer, testnet-wbnb-wrap
    inputs.ts           amount validation shared by server and browser
  browser/
    runtime.ts          browser build: Nym worker, same flows, bypass probes, IP comparison
    policy.ts           CSP shared by the server header, page lockdown and worker shim
    page-guard.ts       page-side guard for fetch, XHR, WebSocket, EventSource, sendBeacon
    worker-shim.ts      code prepended to the Nym worker: records and filters its connections
  sdk/                  Node.js SDK: worker client, RPC allowlist, viem transport
  cli.ts                nymlane CLI
  server.ts             dashboard: server-mode runs, exit-node lookup, static files, CSP header
scripts/
  benchmark.ts          four-phase routing benchmark → evidence JSON
  browser-evidence.ts   headless Chrome run of browser mode, connections recorded via CDP
  build-browser.ts      esbuild bundle of src/browser/ + Brotli copy
  build-report.ts       evidence → masks IPs → routing-report.md + routing-report.json
tests/                  url, rpc, egress guard, flows, registry, directory, browser policy (vitest)
.github/workflows/      CI: npm ci, verify, SDK and extension builds on Node 24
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
- Browser mode: the CSP keeps `wss:` open for the Nym worker because entry gateways are ordinary nodes on arbitrary hosts. The worker shim narrows it to gateways registered in the Nym directory, so a BNB WebSocket RPC or an unregistered host is refused; a registered gateway is still a third-party node that sees the visitor's IP. The site sees the visitor's IP when it serves the page. Browser extensions and the browser's own background traffic are outside any page's control.
- The Nym directory exit match is best-effort. An exit can send traffic from an address it does not announce, so a miss does not show a leak; the differing source IPs remain the routing proof. Matching the exit identifies a public Nym node, never the user.
- `mix-dns` and `mix-websocket` depend on the exit's policy and on the public endpoint accepting the connection. A refused check is reported in the routing report and never retried over clearnet.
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
