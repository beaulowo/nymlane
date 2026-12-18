# Nymlane Routing Report

> Generated 2026-12-18T00:24:06.480Z from `benchmark-1797523130796.json` (evidence collected 2026-12-17T15:56:12.444Z → 2026-12-17T15:58:50.793Z).
> Environment: Node.js 26.13.1 on darwin/arm64, 5 run(s) per flow per route.

## Status: **PASS**

`allThreeFlowsMeasured` ✓ · `allFlowsMeasured` ✓ · `sourceIpsDiffer` ✓ · `exitNodeVerified` ✓ · `negativeControlPassed` ✓ · `bypassSelfTestPassed` ✓ · `noViolations` ✓ · `noAppPhaseNativeConnections` ✓ · `allAppEgressMixnet` ✓ · `allDirectEgressClearnet` ✓ · `browserMode` ✓

## Summary

| Flow | Chain | Route | Direct median | Mixnet median | Added latency | Slowdown |
| --- | --- | --- | ---: | ---: | ---: | ---: |
| `balance-sync` | BSC mainnet (56) | mixnet | 50 ms | 1,240 ms | +1,190 ms | ×24.80 |
| `agent-quote` | BSC mainnet (56) | mixnet | 48 ms | 1,181 ms | +1,133 ms | ×24.60 |
| `opbnb-sync` | opBNB mainnet (204) | mixnet | 55 ms | 2,636 ms | +2,581 ms | ×47.93 |
| `testnet-transfer` | BSC testnet (97) | mixnet | 900 ms | 5,148 ms | +4,248 ms | ×5.72 |
| `testnet-wbnb-wrap` | BSC testnet (97) | mixnet | 953 ms | 5,708 ms | +4,755 ms | ×5.99 |

Tunnel setup (process-wide, measured separately from flows): **9,503 ms**.

## 1. Outbound flows

Every destination the runtime contacts, marked **mixnet** or **clearnet**, with the reason for each clearnet flow (`src/core/registry.ts`).

### User flows (all mixnet)

| Flow | Chain | Destination | RPC sequence |
| --- | --- | --- | --- |
| `balance-sync` | BSC mainnet (56) | `https://bsc-dataseed.bnbchain.org` | eth_blockNumber, eth_getBalance, eth_getTransactionCount, eth_call:WBNB.balanceOf, eth_call:USDT.balanceOf, eth_call:CAKE.balanceOf |
| `agent-quote` | BSC mainnet (56) | `https://bsc-dataseed.bnbchain.org, https://coins.llama.fi` | eth_blockNumber, eth_gasPrice, eth_call:PancakeRouter.getAmountsOut(BNB->USDT), eth_call:PancakeRouter.getAmountsOut(BNB->CAKE), GET coins.llama.fi/prices/current/coingecko:binancecoin |
| `opbnb-sync` | opBNB mainnet (204) | `https://opbnb-mainnet-rpc.bnbchain.org` | eth_chainId, eth_blockNumber, eth_gasPrice, eth_call:Multicall3(0xcA11bde05977b3631167028862bE2a173976CA11).aggregate3[getEthBalance, WBNB.balanceOf] |
| `testnet-transfer` | BSC testnet (97) | `https://data-seed-prebsc-2-s1.bnbchain.org:8545` | eth_chainId, eth_getTransactionCount, eth_gasPrice, eth_estimateGas, eth_getBalance, eth_sendRawTransaction, eth_getTransactionReceipt, eth_getTransactionByHash |
| `testnet-wbnb-wrap` | BSC testnet (97) | `https://data-seed-prebsc-2-s1.bnbchain.org:8545` | eth_chainId, eth_getTransactionCount, eth_gasPrice, eth_estimateGas, eth_getBalance, eth_call:WBNB.balanceOf, eth_sendRawTransaction, eth_getTransactionReceipt, eth_getTransactionByHash |

### Support flows: Nym control, benchmark and website

| Flow | Kind | Route | Destination | Reason / purpose |
| --- | --- | --- | --- | --- |
| `nym-topology-bootstrap` | nym-control | clearnet | `https://validator.nymtech.net` | The Nym client must learn the mixnet topology before it can send a packet. Required by the Nym SDK; no application payload. |
| `nym-entry-gateway` | nym-control | clearnet | `wss://<entry-gateway>:9001` | Entry gateway is the first hop for mixnet packets. It sees the user IP and that Nym is in use, but not destinations or payloads. |
| `report-echo-mixnet` | benchmark | mixnet | `https://api.ipify.org` | Source-IP echo through the mixnet for the routing report positive proof. |
| `report-echo-direct` | benchmark | clearnet | `https://api.ipify.org` | Direct half of the source-IP comparison; benchmark-only, never used by a user flow. |
| `report-direct-baseline` | benchmark | clearnet | `same RPC hosts as user flows` | Required to compute latency with and without the mixnet. Runs only in the report harness baseline phase; unavailable to the shielded runtime. |
| `dashboard-tunnel-health` | website | mixnet | `https://bsc-dataseed.bnbchain.org` | Hosted dashboard only: an eth_blockNumber probe through the mixnet every 30 seconds while idle keeps the tunnel warm and replaces it if it stalls. |
| `browser-user-flows` | website | mixnet | `https://bsc-dataseed.bnbchain.org, https://opbnb-mainnet-rpc.bnbchain.org, https://coins.llama.fi` | Browser mode: balance-sync, agent-quote and opbnb-sync run in the visitor's browser through a Nym client in a Web Worker, so the RPC and API providers see a Nym exit instead of the visitor. |
| `wallet-testnet` | website | mixnet | `https://data-seed-prebsc-2-s1.bnbchain.org:8545` | The browser wallet reads tBNB, checks fees, signs in the tab after review and verifies the transaction receipt over Nym. |
| `chrome-extension-wallet` | website | mixnet | `https://data-seed-prebsc-2-s1.bnbchain.org:8545` | Chrome MV3 extension: an EIP-6963 provider for dApps whose balance reads and approved testnet transfers run through a Nym client in an offscreen document. |
| `tri-transport-checks` | benchmark | mixnet | `mix-dns: bsc-dataseed.bnbchain.org, opbnb-mainnet-rpc.bnbchain.org; mix-websocket: wss://bsc-rpc.publicnode.com` | Benchmark and CLI only: hostname resolution through mix-dns, and an eth_subscribe newHeads stream through mix-websocket that must deliver live BSC blocks. |
| `browser-tunnel-keepalive` | website | mixnet | `https://bsc-dataseed.bnbchain.org` | Browser mode: an eth_chainId request through the mixnet right after connecting, to reject a route whose exit does not answer, then every 30 seconds while the tab is visible, for up to 10 minutes after the last use, so the tunnel does not stall between runs. |
| `browser-exit-ip-echo` | website | mixnet | `https://api.ipify.org` | Browser mode, on request: source-IP echo through the mixnet, shown next to the address this site sees, so the visitor can compare the two. |
| `browser-nym-control` | nym-control | clearnet | `https://validator.nymtech.net, wss://<entry-gateway>` | Same as nym-topology-bootstrap and nym-entry-gateway, from the browser. The page CSP allows only these besides this site; the worker shim refuses any other HTTPS. |
| `wallet-ohttp` | website | clearnet | `Configured OHTTP relay and fixed gateway` | A preconnected gateway avoids browser startup. The relay sees the client IP, the gateway sees the address. Independent operators are required for separation. |
| `nym-directory-exit-check` | nym-control | clearnet | `https://validator.nymtech.net` | Wallet and agent flows never call this endpoint. The server caches the directory for 5 minutes and matches the exit IP locally. The benchmark checks the directory after the measured flows. |
| `browser-client-ip` | website | clearnet | `dashboard origin (self-hosted)` | The visitor already sends this IP to the site when loading the page; it is returned to them only and not stored. |
| `dashboard-static-assets` | website | clearnet | `dashboard origin (self-hosted)` | The browser must load the app itself. No wallet address, RPC payload, or API credential is in these requests. |

### Observed in this run

- **App phase (shielded runtime):** 58 egress request(s), routes: all `mixnet`. Hosts: `api.ipify.org`, `bsc-dataseed.bnbchain.org`, `coins.llama.fi`, `data-seed-prebsc-2-s1.bnbchain.org`, `opbnb-mainnet-rpc.bnbchain.org`.
- **Baseline phase (benchmark-only clearnet):** 100 request(s), routes: all `clearnet`. Hosts: `api.ipify.org`, `bsc-dataseed.bnbchain.org`, `coins.llama.fi`, `data-seed-prebsc-2-s1.bnbchain.org`, `opbnb-mainnet-rpc.bnbchain.org`.
- **Nym tunnel hosts (setup phase, clearnet by design):** `validator.nymtech.net`, `exits-nl-05.aurorasky.org`. These are the Nym API topology bootstrap and the entry-gateway WebSocket connection required before any packet can enter the mixnet.
- **Runtime scope:** flows receive only `ShieldedRuntime.transport` (`MixTransport` → `mixFetch`). `DirectTransport` exists only for the benchmark baseline phase and is never handed to a flow. The dashboard is a separate website flow (static assets from its own origin).

## 2. Source IP check

One echo service (`https://api.ipify.org`) was asked for the source IP along both paths.

| Path | Result | Masked for publication | Echo time |
| --- | --- | --- | ---: |
| Direct (clearnet) | responded | `203.0.113.0/24` | 488 ms |
| Mixnet | responded | `198.51.100.0/24` | 11,019 ms |

**Addresses differ: yes**

### Nym Validator Directory Exit Match

After the tunnel closed, the unmasked mixnet echo address was compared with the `ip_address` lists of **903** nodes in the public Nym directory (`validator.nymtech.net/api/v2/nym-nodes/described`, checked 2026-12-17T15:58:50.793Z).

| Field | Value |
| --- | --- |
| Result | **matched a registered Nym node** |
| Node ID | 1981 |
| Location | AU |
| Ed25519 identity key | `AG1jucgspds2xXJAftZHr7tqf3haPNjWLyRsn9NzfWje` |
| Declared exit roles | IPR yes · NR yes |
| Masked exit address | `198.51.100.0/24` |

- The direct address is the host's own clearnet IP. The mixnet address is the egress IP observed by the destination through the mixnet (the exit gateway's egress), so a different address proves the mixnet request did not leave from the host's clearnet address.
- **Masking:** real addresses are withheld from this report and from `routing-report.json`; they appear only in the local, gitignored `evidence/` file. The report shows documentation ranges assigned by path (`203.0.113.0/24` direct, `198.51.100.0/24` mixnet) as Nym's routing-report checklist recommends.
- **Directory match:** the matched node is public Nym infrastructure, so its directory identity is published. The host's own address is never sent to the directory and stays masked.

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

### Negative Control (`CAUGHT_FAIL`)

A detector that never fires proves nothing, so after the app metrics above were recorded the benchmark opened one raw TCP socket to a local server with `net.connect` captured before the guard was installed. The guard cannot see it; the independent `net.client.socket` monitor must record it as a violation. The expected outcome is a caught failure.

| Probe | Target | Expected | Observed | Result |
| --- | --- | --- | --- | --- |
| raw `net.connect` (unguarded) | `127.0.0.1:63310` | `CAUGHT_FAIL`: monitor records an app-phase violation | 1 violation(s), first `127.0.0.1:63310` | PASS |

- This deliberate violation is excluded from the counts above, which were copied before the control ran. Loopback is used so the control sends nothing off the host.

### Limits of this check

- This is an application-level, in-process guard plus independent diagnostics, **not a kernel firewall**. Code that bypasses Node's instrumented APIs — a native addon, a child process, or raw syscalls — is outside its reach and must be constrained at deployment level (container/network policy, allowlisted process tree).
- `net.client.socket` reports new TCP connections only. It does not show UDP/QUIC, DNS lookups, or reused keep-alive sockets. Nymlane's flows use only the mixnet transport and batch RPC calls; `dgram.createSocket` is blocked by the guard. The monitor is detection-only and never destroys sockets; enforcement is the guard, which stops instrumented APIs before any socket opens.
- Tunnel-host reuse is allowed during the app phase because the Nym SDK can refresh topology or reconnect its gateway. Those clearnet flows are enumerated in Part 1.
- Browser mode has no `net.client.socket`. There the worker shim pins every worker WebSocket to an entry gateway registered in the public Nym directory (host and port), and Chrome DevTools Protocol records the wire from outside the page (Part 5).
- The mixnet hides the user's IP from the destination; it does not encrypt what the destination sees in the request itself. The RPC provider still sees wallet addresses, quotes, and signed transactions in payloads, and can correlate by content and timing. The exit gateway sees destination hostnames and TLS protects payloads in transit.

## 4. Latency

Tunnel setup is measured once per process and excluded from flow timings: **9,503 ms** (state: `ready`).

| Flow | Direct samples | Direct median | Mixnet samples | Mixnet median | Added | Slowdown |
| --- | --- | ---: | --- | ---: | ---: | ---: |
| `balance-sync` | 491 ms, 50 ms, 49 ms, 48 ms, 50 ms | 50 ms | 11,587 ms, 1,128 ms, 951 ms, 1,240 ms, 1,812 ms | 1,240 ms | +1,190 ms | ×24.80 |
| `agent-quote` | 383 ms, 48 ms, 45 ms, 47 ms, 287 ms | 48 ms | 9,412 ms, 1,158 ms, 1,176 ms, 1,181 ms, 1,432 ms | 1,181 ms | +1,133 ms | ×24.60 |
| `opbnb-sync` | 353 ms, 54 ms, 55 ms, 55 ms, 52 ms | 55 ms | 10,411 ms, 2,636 ms, 1,977 ms, 2,104 ms, 3,289 ms | 2,636 ms | +2,581 ms | ×47.93 |
| `testnet-transfer` | 1,309 ms, 656 ms, 902 ms, 898 ms, 900 ms | 900 ms | 10,753 ms, 4,320 ms, 4,580 ms, 6,420 ms, 5,148 ms | 5,148 ms | +4,248 ms | ×5.72 |
| `testnet-wbnb-wrap` | 953 ms, 949 ms, 956 ms, 951 ms, 4,463 ms | 953 ms | 5,345 ms, 6,154 ms, 5,708 ms, 5,622 ms, 6,238 ms | 5,708 ms | +4,755 ms | ×5.99 |

- **Method:** each sample is wall-clock time around one complete flow (`performance.now()`), including every RPC round trip and, for the testnet writes, local signing, broadcast, receipt polling, and receipt verification. Direct and mixnet runs use identical inputs and parameters.
- **Batching:** `balance-sync` and `opbnb-sync` each send one JSON-RPC batch over one mixnet HTTPS request. `agent-quote` sends its RPC batch and the DeFiLlama price request in parallel. `testnet-transfer` and `testnet-wbnb-wrap` need preflight, broadcast, and at least one receipt poll; the wrap also reads WBNB again after confirmation.
- **Receipt polling:** both routes poll every 250 ms with a 240000 ms budget. A poll attempt over the mixnet can itself take seconds, so the transfer flow reflects real confirmation UX.
- **Sample size:** 5 run(s) per flow per route on one host; medians summarise these runs. Mixnet timing varies with gateway assignment, mix-node conditions, and exit availability.
- **Tunnel warm:** the tunnel is set up once before the app phase; all flow measurements run against the ready tunnel. Tunnel setup is reported separately above and was not included in the mixnet medians.

### Flow outputs (latest successful mixnet run)

#### `balance-sync` — Private BNB, WBNB, USDT, CAKE balance and nonce sync in one RPC batch.

- **Address:** `0x000000000000000000000000000000000000dEaD` on **BNB Smart Chain Mainnet** (chain 56)
- **Block:** 139901054 · **Nonce:** 0
- **BNB:** 18,149,843.372983 BNB
- **WBNB** (`0xbb4CdB9CBd36B01bD1cBaEBF2De08d9173bc095c`): 27.035013
- **USDT** (`0x55d398326f99059fF775485246999027B3197955`): 315,540.201904
- **CAKE** (`0x0E09FaBB73Bd3Ade0a17ECC321fD13a19e81cE82`): 5,762,629,259.95567

#### `agent-quote` — Agent pre-trade brief: WBNB/USDT and WBNB/CAKE PancakeSwap V2 quotes plus gas price, with the DeFiLlama BNB/USD spot price.

- **Chain:** BNB Smart Chain Mainnet (chain 56) at block 139901086
- **Gas price:** 0.05 gwei
- **BNB/USDT:** 1 BNB → 438.685113 USDT (PancakeSwap V2 Router `0x10ed43c718714eb63d5aa57b78b54704e256024e`)
- **BNB/CAKE:** 1 BNB → 310.778574 CAKE (PancakeSwap V2 Router `0x10ed43c718714eb63d5aa57b78b54704e256024e`)
- **DeFiLlama BNB/USD:** $439.44 (`coins.llama.fi` API over the mixnet, price time 2026-12-17T15:57:13.000Z)

#### `opbnb-sync` — opBNB L2 balance sync: chain check, block, gas price and one Multicall3 call for BNB and predeploy WBNB (0x4200000000000000000000000000000000000006).

- **Address:** `0x000000000000000000000000000000000000dEaD` on **opBNB Mainnet** (chain 204)
- **Block:** 217624510 · **Gas price:** 0.001 gwei
- **BNB:** 0.054873 BNB
- **WBNB** (predeploy `0x4200000000000000000000000000000000000006`): 0
- **Multicall3:** `0xcA11bde05977b3631167028862bE2a173976CA11` aggregate3, both subcalls succeeded

#### `testnet-transfer` — Local signing and broadcast of a small BNB testnet transfer, then receipt confirmation, all reads and writes over the mixnet.

- **Status:** success · **Chain:** BNB Smart Chain Testnet (chain 97)
- **Transaction:** [`0xb2d35b58cb9e4a7a85287d22b5e6b2916325826927772d2ce80b5eec34ec818b`](https://testnet.bscscan.com/tx/0xb2d35b58cb9e4a7a85287d22b5e6b2916325826927772d2ce80b5eec34ec818b)
- **Explorer:** https://testnet.bscscan.com/tx/0xb2d35b58cb9e4a7a85287d22b5e6b2916325826927772d2ce80b5eec34ec818b
- **Block:** 149030002 · **Nonce:** 26 · **Broadcast:** accepted · **Receipt polls:** 1
- **From:** `0x8EE2aD4cd8D85Cbe793cE91E0744B9EB5899EeE0`
- **To:** `0x8EE2aD4cd8D85Cbe793cE91E0744B9EB5899EeE0`
- **Value:** 0.00001 tBNB
- **Fee:** 0.0000021 tBNB (21000 gas @ 0.1 gwei)

#### `testnet-wbnb-wrap` — Contract write: local signing of WBNB.deposit() (0xae13d989daC2f0dEbFf460aC112a837C89BAa7cd) for a small tBNB amount, then the Deposit event and WBNB balance delta are verified, all over the mixnet.

- **Status:** success · **Chain:** BNB Smart Chain Testnet (chain 97)
- **Transaction:** [`0xe77aafb00f967e0f59b77bdb183bd45bcdb6a1171d75b9cab1cb7ffe0899ef7c`](https://testnet.bscscan.com/tx/0xe77aafb00f967e0f59b77bdb183bd45bcdb6a1171d75b9cab1cb7ffe0899ef7c)
- **Call:** `0xae13d989daC2f0dEbFf460aC112a837C89BAa7cd`.deposit() from `0x8EE2aD4cd8D85Cbe793cE91E0744B9EB5899EeE0` with 0.00001 tBNB
- **Block:** 149030065 · **Nonce:** 31 · **Broadcast:** accepted · **Receipt polls:** 1
- **Deposit event:** verified in the receipt logs
- **WBNB balance:** 0.00009 → 0.0001 (delta +0.00001 WBNB)
- **Fee:** 0.0000027938 tBNB (27938 gas @ 0.1 gwei)

### Tri-transport checks: mix-dns & mix-websocket

Run in the app phase on the same tunnel, guard and monitor as the flows. A failure is recorded here and never retried over clearnet; these checks do not gate the status.

| Transport | Target | Result | Detail | Time |
| --- | --- | --- | --- | ---: |
| mix-dns | `bsc-dataseed.bnbchain.org` | PASS | resolved to `99.83.157.69` | 1 ms |
| mix-dns | `opbnb-mainnet-rpc.bnbchain.org` | PASS | resolved to `76.223.60.84` | 0 ms |
| mix-websocket | `wss://bsc-rpc.publicnode.com` | PASS | 2 live `newHeads` block(s): #139901284 `0xe62a0200…`, #139901285 `0x0df4945d…` | 8,212 ms |

## 5. Browser mode

The same `balance-sync`, `agent-quote`, `opbnb-sync` flows, run inside a browser by the visitor's own Nym client (smolmix-wasm in a Web Worker). Collected 2026-12-18T00:23:09.064Z → 2026-12-18T00:23:59.541Z in headless HeadlessChrome/159.0.0.0 by `scripts/browser-evidence.ts` from `browser-2026-12-18T00-23-09-064Z.json`.

`setup` ✓ · `flowsSucceeded` ✓ · `exitIpDiffers` ✓ · `probesBlocked` ✓ · `noDirectRpcOnWire` ✓

### What the browser actually connected to

Recorded by Chrome DevTools Protocol from outside the page, so it covers the page and the mixnet worker and does not rely on Nymlane's own accounting.

| Kind | Host | Outcome | Count |
| --- | --- | --- | ---: |
| http | `static.cloudflareinsights.com` | failed: csp | 1 |
| http | `nymlane.0x39.tech` | status 200 | 14 |
| http | `(blob: worker script)` | status 200 | 1 |
| http | `validator.nymtech.net` | status 200 | 8 |
| websocket | `nym-exit.ua12.bhsysmx.st:9001` | opened | 2 |
| http | `bsc-dataseed.bnbchain.org` | failed: csp | 2 |

- `failed: csp` means Chrome refused the connection before it left the browser. Rows for BNB hosts are the bypass probes below, not flow traffic.
- `static.cloudflareinsights.com` is a Web Analytics script the CDN injects into the hosted page. The CSP refuses it too, so it never loads.

### Source IP

| Seen by | Masked for publication |
| --- | --- |
| This dashboard (visitor address) | `203.0.113.0/24` |
| `api.ipify.org` through the browser's mixnet client | `198.51.100.0/24` |

**Addresses differ: yes**

- **Nym exit node:** matched **Node #1995** (HK, `nym-exit.hk.avril14th.org`, Ed25519 `BAtj3hwFMC5PsxdCXXqvy3asAEKCpVRX9pMuvufvhDAL`) among 904 described Nym nodes.

### Bypass probes

Each browser egress API is tried against a BNB RPC host twice: through the guarded API, then through the untouched native API, so the browser's Content-Security-Policy is tested without the guard.

| API | Target | Guard | Browser CSP | Result |
| --- | --- | --- | --- | --- |
| `fetch` | `bsc-dataseed.bnbchain.org` | refused | refused | PASS |
| `XMLHttpRequest` | `bsc-dataseed.bnbchain.org` | refused | refused | PASS |
| `WebSocket` | `bsc-rpc.publicnode.com` | refused | refused | PASS |
| `WebSocket (Trojan :9001)` | `evil-gateway.example:9001` | refused | refused | PASS |
| `EventSource` | `bsc-dataseed.bnbchain.org` | refused | refused | PASS |
| `sendBeacon` | `bsc-dataseed.bnbchain.org` | refused | refused | PASS |

### Latency

Tunnel setup in the browser: **16,667 ms** (WASM load, topology, gateway registration, exit selection). Not included below.

| Flow | Runs | Wall time per run (mixnet) | Median |
| --- | ---: | --- | ---: |
| `balance-sync` | 3 | 806 ms, 967 ms, 932 ms | 932 ms |
| `agent-quote` | 3 | 6,028 ms, 936 ms, 868 ms | 936 ms |
| `opbnb-sync` | 3 | 8,294 ms, 1,851 ms, 1,846 ms | 1,851 ms |

### Enforcement layers in the browser

1. **Content-Security-Policy header** (`src/browser/policy.ts`): `connect-src` allows this site, `https://validator.nymtech.net` and `wss:` only. The mixnet worker is a `blob:` worker and inherits it, so neither page nor worker can open HTTPS to any BNB host.
2. **Page lockdown:** once the worker exists, the page adds a second policy, `connect-src 'self'`. Policies intersect, so the page loses `wss:` and the Nym API; the worker keeps what it needs.
3. **Page guard** (`src/browser/page-guard.ts`): cross-origin `fetch`, `XMLHttpRequest`, `WebSocket`, `EventSource` and `sendBeacon` throw before the browser is asked.
4. **Worker shim** (`src/browser/worker-shim.ts`): prepended to the Nym worker before its code runs; records every connection it opens, refuses HTTP(S) outside the Nym API, and pins WebSockets to entry gateways registered in the public Nym directory (`validator.nymtech.net`), host and port.

Gateway pinning in this run: **1362** registered Nym gateway hosts loaded; worker connections refused: **0**.

### Limits of browser mode

- The CSP keeps `wss:` open because entry gateways are ordinary Nym nodes on arbitrary hosts. The worker shim narrows it to gateways registered in the Nym directory, so a BNB WebSocket RPC or an unregistered host is refused inside the worker. A registered gateway is still a third-party node.
- This site sees the visitor's IP when it serves the page, and the entry gateway sees it when the tunnel connects. Neither sees the RPC payloads; the RPC provider sees the Nym exit's address.
- Extensions and the browser itself (DNS prefetch, safe browsing, sync) are outside any page's control.

## Reproduction

```bash
npm install
npm run verify
# .env.local (gitignored): disposable BSC testnet-only key + recipient
npm run benchmark -- --runs 5 --self-transfer
npm run report -- --evidence evidence/benchmark-1797523130796.json
npm run cli -- flows
# browser mode: build the bundle, serve, then drive headless Chrome
npm run build:browser && npm run serve   # another terminal
npm run browser-evidence -- --url http://127.0.0.1:8799/
```

Raw evidence for this report: `evidence/benchmark-1797523130796.json` (local, gitignored; contains the unmasked echo IPs). This report and `routing-report.json` are generated from it.

### Out-of-scope and honesty notes

- On-chain address privacy is out of scope for this track; Nymlane protects network-layer linkage between the user's IP and BNB Chain RPC traffic.
- User flows are read-only on BSC mainnet and opBNB mainnet. The two write flows, `testnet-transfer` and `testnet-wbnb-wrap`, run on BSC testnet (chain 97) with a disposable key and no mainnet funds.
- A hosted dashboard adds one clearnet leg by nature: the browser fetches the dashboard and calls its own API from the app origin (listed in Part 1). In server mode the sensitive leg, the Node runtime's RPC traffic, goes through the mixnet. In browser mode (Part 5) the visitor's own RPC traffic goes through a mixnet client in their browser.

