# Nymlane Routing Report

> Generated 2026-12-16T06:12:39.923Z from `benchmark-1797349610791.json` (evidence collected 2026-12-15T15:45:44.031Z → 2026-12-15T15:46:50.789Z).
> Environment: Node.js 26.13.1 on darwin/arm64, 5 run(s) per flow per route.

## Status: **PASS**

`allThreeFlowsMeasured` ✓ · `sourceIpsDiffer` ✓ · `bypassSelfTestPassed` ✓ · `noViolations` ✓ · `noAppPhaseNativeConnections` ✓ · `allAppEgressMixnet` ✓ · `allDirectEgressClearnet` ✓ · `browserMode` ✓

## Summary

| Flow | Chain | Route | Direct median | Mixnet median | Added latency | Slowdown |
| --- | --- | --- | ---: | ---: | ---: | ---: |
| `balance-sync` | BSC mainnet (56) | mixnet | 53 ms | 837 ms | +784 ms | ×15.79 |
| `agent-quote` | BSC mainnet (56) | mixnet | 51 ms | 905 ms | +854 ms | ×17.75 |
| `testnet-transfer` | BSC testnet (97) | mixnet | 916 ms | 2,823 ms | +1,907 ms | ×3.08 |

Tunnel setup (process-wide, measured separately from flows): **20,785 ms**.

## 1. Outbound flows

Every destination the runtime contacts, marked **mixnet** or **clearnet**, with the reason for each clearnet flow (`src/core/registry.ts`).

### User flows (all mixnet)

| Flow | Chain | Destination | RPC sequence |
| --- | --- | --- | --- |
| `balance-sync` | BSC mainnet (56) | `https://bsc-dataseed.bnbchain.org` | eth_blockNumber, eth_getBalance, eth_getTransactionCount, eth_call:WBNB.balanceOf, eth_call:USDT.balanceOf, eth_call:CAKE.balanceOf |
| `agent-quote` | BSC mainnet (56) | `https://bsc-dataseed.bnbchain.org` | eth_blockNumber, eth_gasPrice, eth_call:PancakeRouter.getAmountsOut(BNB->USDT), eth_call:PancakeRouter.getAmountsOut(BNB->CAKE) |
| `testnet-transfer` | BSC testnet (97) | `https://data-seed-prebsc-2-s1.bnbchain.org:8545` | eth_chainId, eth_getTransactionCount, eth_gasPrice, eth_estimateGas, eth_getBalance, eth_sendRawTransaction, eth_getTransactionReceipt, eth_getTransactionByHash |

### Clearnet flows and benchmark-only flows

| Flow | Kind | Route | Destination | Reason / purpose |
| --- | --- | --- | --- | --- |
| `nym-topology-bootstrap` | nym-control | clearnet | `https://validator.nymtech.net` | The Nym client must learn the mixnet topology before it can send a packet. Required by the Nym SDK; no application payload. |
| `nym-entry-gateway` | nym-control | clearnet | `wss://<entry-gateway>:9001` | Entry gateway is the first hop for mixnet packets. It sees the user IP and that Nym is in use, but not destinations or payloads. |
| `report-echo-mixnet` | benchmark | mixnet | `https://api.ipify.org` | Source-IP echo through the mixnet for the routing report positive proof. |
| `report-echo-direct` | benchmark | clearnet | `https://api.ipify.org` | Direct half of the source-IP comparison; benchmark-only, never used by a user flow. |
| `report-direct-baseline` | benchmark | clearnet | `same RPC hosts as user flows` | Required to compute latency with and without the mixnet. Runs only in the report harness baseline phase; unavailable to the shielded runtime. |
| `dashboard-tunnel-health` | website | mixnet | `https://bsc-dataseed.bnbchain.org` | Hosted dashboard only: an eth_blockNumber probe through the mixnet every 30 seconds while idle keeps the tunnel warm and replaces it if it stalls. |
| `browser-user-flows` | website | mixnet | `https://bsc-dataseed.bnbchain.org` | Browser mode: balance-sync and agent-quote run in the visitor's browser through a Nym client in a Web Worker, so the RPC provider sees a Nym exit instead of the visitor. |
| `browser-tunnel-keepalive` | website | mixnet | `https://bsc-dataseed.bnbchain.org` | Browser mode: an eth_chainId request through the mixnet every 30 seconds while the tab is visible, for up to 10 minutes after the last use, so the tunnel does not stall between runs. |
| `browser-exit-ip-echo` | website | mixnet | `https://api.ipify.org` | Browser mode, on request: source-IP echo through the mixnet, shown next to the address this site sees, so the visitor can compare the two. |
| `browser-nym-control` | nym-control | clearnet | `https://validator.nymtech.net, wss://<entry-gateway>` | Same as nym-topology-bootstrap and nym-entry-gateway, from the browser. The page CSP allows only these besides this site; the worker shim refuses any other HTTPS. |
| `browser-client-ip` | website | clearnet | `dashboard origin (self-hosted)` | The visitor already sends this IP to the site when loading the page; it is returned to them only and not stored. |
| `dashboard-static-assets` | website | clearnet | `dashboard origin (self-hosted)` | The browser must load the app itself. No wallet address, RPC payload, or API credential is in these requests. |

### Observed in this run

- **App phase (shielded runtime):** 27 egress request(s), routes: all `mixnet`. Hosts: `api.ipify.org`, `bsc-dataseed.bnbchain.org`, `data-seed-prebsc-2-s1.bnbchain.org`.
- **Baseline phase (benchmark-only clearnet):** 40 request(s), routes: all `clearnet`. Hosts: `api.ipify.org`, `bsc-dataseed.bnbchain.org`, `data-seed-prebsc-2-s1.bnbchain.org`.
- **Nym tunnel hosts (setup phase, clearnet by design):** `validator.nymtech.net`, `node-09.privacymeow.fyi`. These are the Nym API topology bootstrap and the entry-gateway WebSocket connection required before any packet can enter the mixnet.
- **Runtime scope:** flows receive only `ShieldedRuntime.transport` (`MixTransport` → `mixFetch`). `DirectTransport` exists only for the benchmark baseline phase and is never handed to a flow. The dashboard is a separate website flow (static assets from its own origin).

## 2. Source IP check

One echo service (`https://api.ipify.org`) was asked for the source IP along both paths.

| Path | Result | Masked for publication | Echo time |
| --- | --- | --- | ---: |
| Direct (clearnet) | responded | `203.0.113.0/24` | 514 ms |
| Mixnet | responded | `198.51.100.0/24` | 5,520 ms |

**Addresses differ: yes**

- The direct address is the host's own clearnet IP. The mixnet address is the egress IP observed by the destination through the mixnet (the exit gateway's egress), so a different address proves the mixnet request did not leave from the host's clearnet address.
- **Masking:** real addresses are withheld from this report and from `routing-report.json`; they appear only in the local, gitignored `evidence/` file. The report shows documentation ranges assigned by path (`203.0.113.0/24` direct, `198.51.100.0/24` mixnet) as Nym's routing-report checklist recommends.

## 3. Bypass check

### Enforcement

After `setupMixTunnel()` resolves, Nymlane freezes the hosts contacted during setup as the Nym tunnel hosts and installs an in-process egress guard for the whole `app` phase. The guard wraps `globalThis.fetch`, `http.request/get`, `https.request/get`, `net.connect`, `net.createConnection`, `tls.connect`, `globalThis.WebSocket`, and `dgram.createSocket`. Any destination outside the frozen tunnel-host allowlist throws `BypassBlockedError` before the underlying API runs. There is no clearnet fallback in `MixTransport`; a mixnet failure fails the flow.

### Independent detection

A subscriber on Node.js's `net.client.socket` diagnostics channel records every new TCP connection attempt and the phase in which the socket opened. Node.js requires 22.17+, 24.2+, or 25+; this run used Node.js 26.13.1. Any connection attempt opened in the `app` phase whose host is not a frozen tunnel host is a bypass violation, and `ShieldedRuntime.assertClean()` fails the flow after every run.

### Self-test in the app phase

| API | Destination | Expected | Observed | Result |
| --- | --- | --- | --- | --- |
| `fetch` | `https://bsc-dataseed.bnbchain.org` | blocked | `BypassBlockedError` | PASS |
| `http.request` | `http://bsc-dataseed.bnbchain.org` | blocked | `BypassBlockedError` | PASS |
| `https.request` | `https://bsc-dataseed.bnbchain.org` | blocked | `BypassBlockedError` | PASS |
| `https.get` | `https://data-seed-prebsc-2-s1.bnbchain.org:8545` | blocked | `BypassBlockedError` | PASS |
| `net.connect` | `tcp://bsc-dataseed.bnbchain.org:443` | blocked | `BypassBlockedError` | PASS |
| `net.connect` | `tcp://data-seed-prebsc-2-s1.bnbchain.org:443` | blocked | `BypassBlockedError` | PASS |
| `tls.connect` | `tls://bsc-dataseed.bnbchain.org:443` | blocked | `BypassBlockedError` | PASS |
| `dgram.createSocket` | `udp:*` | blocked | `BypassBlockedError` | PASS |
| `WebSocket` | `wss://example.com:443` | blocked | `BypassBlockedError` | PASS |

- **Self-test:** 9/9 direct attempts blocked
- **App-phase native TCP connections recorded:** 0 (expected 0)
- **Bypass violations:** 0 (expected 0)
- **Guard-blocked attempts (runtime counter):** 9

### Limits of this check

- This is an application-level, in-process guard plus independent diagnostics, **not a kernel firewall**. Code that bypasses Node's instrumented APIs — a native addon, a child process, or raw syscalls — is outside its reach and must be constrained at deployment level (container/network policy, allowlisted process tree).
- `net.client.socket` reports new TCP connections only. It does not show UDP/QUIC, DNS lookups, or reused keep-alive sockets. Nymlane's flows use only the mixnet transport and batch RPC calls; `dgram.createSocket` is blocked by the guard. The monitor is detection-only and never destroys sockets; enforcement is the guard, which stops instrumented APIs before any socket opens.
- Tunnel-host reuse is allowed during the app phase because the Nym SDK can refresh topology or reconnect its gateway. Those clearnet flows are enumerated in Part 1.
- The mixnet hides the user's IP from the destination; it does not encrypt what the destination sees in the request itself. The RPC provider still sees wallet addresses, quotes, and signed transactions in payloads, and can correlate by content and timing. The exit gateway sees destination hostnames and TLS protects payloads in transit.

## 4. Latency

Tunnel setup is measured once per process and excluded from flow timings: **20,785 ms** (state: `ready`).

| Flow | Direct samples | Direct median | Mixnet samples | Mixnet median | Added | Slowdown |
| --- | --- | ---: | --- | ---: | ---: | ---: |
| `balance-sync` | 409 ms, 54 ms, 53 ms, 53 ms, 52 ms | 53 ms | 7,360 ms, 1,050 ms, 837 ms, 771 ms, 741 ms | 837 ms | +784 ms | ×15.79 |
| `agent-quote` | 52 ms, 53 ms, 50 ms, 50 ms, 51 ms | 51 ms | 683 ms, 905 ms, 649 ms, 1,079 ms, 971 ms | 905 ms | +854 ms | ×17.75 |
| `testnet-transfer` | 838 ms, 916 ms, 912 ms, 920 ms, 920 ms | 916 ms | 8,047 ms, 3,323 ms, 2,823 ms, 2,677 ms, 2,623 ms | 2,823 ms | +1,907 ms | ×3.08 |

- **Method:** each sample is wall-clock time around one complete flow (`performance.now()`), including every RPC round trip and, for `testnet-transfer`, local signing, broadcast, receipt polling, and receipt verification. Direct and mixnet runs use identical inputs and parameters.
- **Batching:** `balance-sync` and `agent-quote` each send one JSON-RPC batch over one mixnet HTTPS request, so their mixnet cost is dominated by a single round trip. `testnet-transfer` needs preflight, broadcast, and at least one receipt poll.
- **Receipt polling:** both routes poll every 250 ms with a 240000 ms budget. A poll attempt over the mixnet can itself take seconds, so the transfer flow reflects real confirmation UX.
- **Sample size:** 5 run(s) per flow per route on one host; medians summarise these runs. Mixnet timing varies with gateway assignment, mix-node conditions, and exit availability.
- **Tunnel warm:** the tunnel is set up once before the app phase; all flow measurements run against the ready tunnel. Tunnel setup is reported separately above and was not included in the mixnet medians.

### Flow outputs (latest successful mixnet run)

#### `balance-sync` — Private BNB, WBNB, USDT, CAKE balance and nonce sync in one RPC batch.

- **Address:** `0x000000000000000000000000000000000000dEaD` on **BNB Smart Chain Mainnet** (chain 56)
- **Block:** 139515853 · **Nonce:** 0
- **BNB:** 18,149,717.622123 BNB
- **WBNB** (`0xbb4CdB9CBd36B01bD1cBaEBF2De08d9173bc095c`): 27.034963
- **USDT** (`0x55d398326f99059fF775485246999027B3197955`): 315,283.194584
- **CAKE** (`0x0E09FaBB73Bd3Ade0a17ECC321fD13a19e81cE82`): 5,762,629,259.95567

#### `agent-quote` — Agent pre-trade brief: WBNB/USDT and WBNB/CAKE PancakeSwap V2 quotes plus gas price.

- **Chain:** BNB Smart Chain Mainnet (chain 56) at block 139515861
- **Gas price:** 0.05 gwei
- **BNB/USDT:** 1 BNB → 429.90906 USDT (PancakeSwap V2 Router `0x10ed43c718714eb63d5aa57b78b54704e256024e`)
- **BNB/CAKE:** 1 BNB → 318.62134 CAKE (PancakeSwap V2 Router `0x10ed43c718714eb63d5aa57b78b54704e256024e`)

#### `testnet-transfer` — Local signing and broadcast of a small BNB testnet transfer, then receipt confirmation, all reads and writes over the mixnet.

- **Status:** success · **Chain:** BNB Smart Chain Testnet (chain 97)
- **Transaction:** [`0xe5b0964a0b917e18553f5c14d75fbd3efc6a80254b05de6e81b639da230a0e75`](https://testnet.bscscan.com/tx/0xe5b0964a0b917e18553f5c14d75fbd3efc6a80254b05de6e81b639da230a0e75)
- **Explorer:** https://testnet.bscscan.com/tx/0xe5b0964a0b917e18553f5c14d75fbd3efc6a80254b05de6e81b639da230a0e75
- **Block:** 148645667 · **Nonce:** 10 · **Broadcast:** accepted · **Receipt polls:** 1
- **From:** `0x8EE2aD4cd8D85Cbe793cE91E0744B9EB5899EeE0`
- **To:** `0x68102527b6d20655450E56b9B66F8899d4617698`
- **Value:** 0.00005 tBNB
- **Fee:** 0.0000021 tBNB (21000 gas @ 0.1 gwei)

## 5. Browser mode

The same `balance-sync` and `agent-quote` flows, run inside a browser by the visitor's own Nym client (smolmix-wasm in a Web Worker). Collected 2026-12-16T06:11:15.586Z → 2026-12-16T06:12:26.803Z in headless HeadlessChrome/159.0.0.0 by `scripts/browser-evidence.ts` from `browser-2026-12-16T06-11-15-586Z.json`.

`setup` ✓ · `flowsSucceeded` ✓ · `exitIpDiffers` ✓ · `probesBlocked` ✓ · `noDirectRpcOnWire` ✓

### What the browser actually connected to

Recorded by Chrome DevTools Protocol from outside the page, so it covers the page and the mixnet worker and does not rely on Nymlane's own accounting.

| Kind | Host | Outcome | Count |
| --- | --- | --- | ---: |
| http | `static.cloudflareinsights.com` | failed: csp | 1 |
| http | `nymlane.0x39.tech` | status 200 | 13 |
| http | `(blob: worker script)` | status 200 | 1 |
| http | `validator.nymtech.net` | status 200 | 7 |
| websocket | `silentrelay11.testnet25.capetown:9001` | opened | 2 |
| http | `bsc-dataseed.bnbchain.org` | failed: csp | 2 |

- `failed: csp` means Chrome refused the connection before it left the browser. Rows for BNB hosts are the bypass probes below, not flow traffic.
- `static.cloudflareinsights.com` is a Web Analytics script the CDN injects into the hosted page. The CSP refuses it too, so it never loads.

### Source IP

| Seen by | Masked for publication |
| --- | --- |
| This dashboard (visitor address) | `203.0.113.0/24` |
| `api.ipify.org` through the browser's mixnet client | `198.51.100.0/24` |

**Addresses differ: yes**

### Bypass probes

Each browser egress API is tried against a BNB RPC host twice: through the guarded API, then through the untouched native API, so the browser's Content-Security-Policy is tested without the guard.

| API | Target | Guard | Browser CSP | Result |
| --- | --- | --- | --- | --- |
| `fetch` | `bsc-dataseed.bnbchain.org` | refused | refused | PASS |
| `XMLHttpRequest` | `bsc-dataseed.bnbchain.org` | refused | refused | PASS |
| `WebSocket` | `bsc-rpc.publicnode.com` | refused | refused | PASS |
| `EventSource` | `bsc-dataseed.bnbchain.org` | refused | refused | PASS |
| `sendBeacon` | `bsc-dataseed.bnbchain.org` | refused | refused | PASS |

### Latency

Tunnel setup in the browser: **31,133 ms** (WASM load, topology, gateway registration, exit selection). Not included below.

| Flow | Runs | Mixnet time per run | Median |
| --- | ---: | --- | ---: |
| `balance-sync` | 3 | 5,573 ms, 571 ms, 1,014 ms | 1,014 ms |
| `agent-quote` | 3 | 1,451 ms, 1,413 ms, 1,717 ms | 1,451 ms |

### Enforcement layers in the browser

1. **Content-Security-Policy header** (`src/browser/policy.ts`): `connect-src` allows this site, `https://validator.nymtech.net` and `wss:` only. The mixnet worker is a `blob:` worker and inherits it, so neither page nor worker can open HTTPS to any BNB host.
2. **Page lockdown:** once the worker exists, the page adds a second policy, `connect-src 'self'`. Policies intersect, so the page loses `wss:` and the Nym API; the worker keeps what it needs.
3. **Page guard** (`src/browser/page-guard.ts`): cross-origin `fetch`, `XMLHttpRequest`, `WebSocket`, `EventSource` and `sendBeacon` throw before the browser is asked.
4. **Worker shim** (`src/browser/worker-shim.ts`): prepended to the Nym worker before its code runs; records every connection it opens and refuses HTTP(S) outside the Nym API.

### Limits of browser mode

- `wss:` stays open for the worker because entry gateways are ordinary Nym nodes on arbitrary hosts. A BNB WebSocket RPC from the worker would pass the CSP; the worker shim records it, and Nymlane's flows never open one.
- This site sees the visitor's IP when it serves the page, and the entry gateway sees it when the tunnel connects. Neither sees the RPC payloads; the RPC provider sees the Nym exit's address.
- Extensions and the browser itself (DNS prefetch, safe browsing, sync) are outside any page's control.

## Reproduction

```bash
npm install
npm run verify
# .env.local (gitignored): disposable BSC testnet-only key + recipient
npm run benchmark -- --runs 5
npm run report -- --evidence evidence/benchmark-1797349610791.json
npm run cli -- flows
# browser mode: build the bundle, serve, then drive headless Chrome
npm run build:browser && npm run serve   # another terminal
npm run browser-evidence -- --url http://127.0.0.1:8799/
```

Raw evidence for this report: `evidence/benchmark-1797349610791.json` (local, gitignored; contains the unmasked echo IPs). This report and `routing-report.json` are generated from it.

### Out-of-scope and honesty notes

- On-chain address privacy is out of scope for this track; Nymlane protects network-layer linkage between the user's IP and BNB Chain RPC traffic.
- User flows are read-only on BSC mainnet. The only write flow is on BSC testnet (chain 97) with a disposable key and no mainnet funds.
- A hosted dashboard adds one clearnet leg by nature: the browser fetches the dashboard and calls its own API from the app origin (listed in Part 1). In server mode the sensitive leg, the Node runtime's RPC traffic, goes through the mixnet. In browser mode (Part 5) the visitor's own RPC traffic goes through a mixnet client in their browser.

