# Nymlane — Product Brief

> **Private network lane for BNB Chain wallets and agents.**
> Every RPC call, quote request, and signed transaction leaves through the Nym mixnet, or it does not leave at all.

Track: **Nym — Network Privacy for Wallets, Apps and Agents** (BNB Privacy Hackathon)
Status: Day 2 decision record (2026-12-16). Scope is frozen here; implementation follows.

## 1. Problem

A BNB Chain wallet or trading agent leaks network metadata on every request:

- The RPC provider, BscScan-style API, or quote service sees the user's IP address together with wallet addresses, nonces, token balances, and transaction timing.
- A public RPC endpoint can link all of a user's addresses from one IP. A self-hosted node still reveals where the agent runs.
- A VPN moves trust to one operator and does not change the fact that one network hop sees every destination.

On-chain address privacy is a different problem and is **out of scope** for this track. Nymlane protects the network layer: who can associate this IP with this wallet's requests. It also leaves the chain's public state untouched, so every result stays verifiable on BNB Chain.

## 2. Product

Nymlane is a local-first egress runtime, CLI, and live dashboard for BNB Chain wallets and autonomous agents.

1. **One shielded transport.** All application HTTPS traffic goes through `@nymproject/mix-fetch` and the Nym mixnet. The tunnel warms once per process and serves every flow.
2. **Fail-closed.** There is no automatic clearnet fallback. If the tunnel is not ready, an exit refuses a destination, or a request times out, the flow fails visibly. Writes never silently retry: a timed-out broadcast is reconciled by transaction hash before anything else happens.
3. **Egress guard.** Application network APIs are locked during the app phase, and Node's `net.client.socket` diagnostics channel independently records every new TCP connection. Any app-phase connection outside the Nym tunnel hosts is recorded as a bypass and fails the flow.
4. **Proof, not promises.** Every run produces timestamped evidence; one command turns repeated runs into the four-part Nym Routing Report: outbound flows, source-IP comparison, bypass check, latency comparison.

### Target user

- BNB Chain wallet users who do not want their RPC provider to see their IP.
- DeFi or treasury agents whose RPC and API calls reveal strategy and operator location.
- Wallet and agent builders who need a drop-in, auditable private egress layer and a routing report they can show users.

### Why this wins the Nym track

| Rubric | Weight | How Nymlane answers it |
| --- | --- | --- |
| Network-flow coverage | 30% | All three user flows and every RPC in them are mixnet-only. Every clearnet flow is enumerated: two belong to the Nym tunnel itself, one is the benchmark-only direct baseline, one is static dashboard delivery. |
| Routing report | 25% | Generated from repeated real runs with medians, source-IP comparison through one echo service, `net.client.socket` bypass evidence, and an explicit limits section. Follows Nym's own `routing-report` checklist. |
| End-to-end functionality on BNB Chain | 25% | Real BSC mainnet reads, real PancakeSwap V2 quotes, and a real signed BSC testnet transaction broadcast and confirmed over the mixnet, with public explorer links. |
| Use of the BNB stack | 20% | BSC mainnet (chain 56), BSC testnet (chain 97), BEP-20 contracts (WBNB, USDT, CAKE), PancakeSwap V2 Router, BSC RPC endpoints, BscScan testnet verification. |

## 3. Three real flows (frozen)

Each flow is one user action. Each flow makes as few mixnet round trips as possible by batching independent JSON-RPC calls into one HTTPS request.

### Flow 1 — `balance-sync`: private balance and nonce sync

- **User story.** A wallet or user opens an address and wants its BNB and BEP-20 balances plus the next nonce without telling the RPC provider who is asking from where.
- **Chain.** BSC mainnet (56), read-only.
- **RPC sequence (1 mixnet HTTPS request, JSON-RPC batch):**
  1. `eth_blockNumber`
  2. `eth_getBalance(address, latest)`
  3. `eth_getTransactionCount(address, latest)`
  4. `eth_call` WBNB `balanceOf(address)` (`0xbb4CdB9CBd36B01bD1cBaEBF2De08d9173bc095c`)
  5. `eth_call` USDT `balanceOf(address)` (`0x55d398326f99059fF775485246999027B3197955`)
  6. `eth_call` CAKE `balanceOf(address)` (`0x0E09FaBB73Bd3Ade0a17ECC321fD13a19e81cE82`)
- **Output.** Block height, BNB balance, nonce, formatted WBNB/USDT/CAKE balances, route evidence for the single egress request.
- **Why mixnet matters.** The provider would otherwise learn one IP's interest in a specific wallet's balances and nonce.
- **Latency shape.** Single round trip; expected to be the fastest of the three flows after tunnel warm-up.

### Flow 2 — `agent-quote`: agent pre-trade brief

- **User story.** An autonomous agent wants a read-only BNB/USDT and BNB/CAKE quote on PancakeSwap V2 plus the current gas price before deciding anything. It must not reveal its operator's IP or which pairs it is watching.
- **Chain.** BSC mainnet (56), read-only. This is a quote and gas read; it does not execute an MEV-sensitive swap (out of scope).
- **RPC sequence (1 mixnet HTTPS request, JSON-RPC batch):**
  1. `eth_blockNumber`
  2. `eth_gasPrice`
  3. `eth_call` PancakeSwap V2 Router `getAmountsOut(1 BNB, [WBNB, USDT])` (`0x10ED43C718714eb63d5aA57B78B54704E256024E`)
  4. `eth_call` PancakeSwap V2 Router `getAmountsOut(1 BNB, [WBNB, CAKE])`
- **Output.** Block height, gas price in gwei, expected USDT and CAKE out for 1 BNB, route evidence.
- **Why mixnet matters.** A quote request reveals which asset and size an agent is about to trade; tying that to an IP is a trading signal.
- **Latency shape.** Single round trip; richer computation on the RPC node than `balance-sync` but the same network cost.

### Flow 3 — `testnet-transfer`: signed payout with receipt confirmation

- **User story.** An agent executes a small BNB transfer on BSC testnet (disposable testnet-only key) and waits for a verified receipt, without exposing its IP to the RPC provider during nonce read, broadcast, or receipt polling.
- **Chain.** BSC testnet (97), write. Real transaction on a public testnet, no mainnet funds.
- **RPC sequence:**
  1. **Preflight + nonce (1 mixnet request, batch):** `eth_chainId`, `eth_getTransactionCount(from, pending)`, `eth_gasPrice`, `eth_estimateGas({from, to, value})`, `eth_getBalance(from, latest)`.
  2. **Sign locally** with viem (EIP-155 legacy tx, chain 97). Abort before signing if chain id is not 97 or balance cannot cover value + gas.
  3. **Broadcast (1 mixnet request):** `eth_sendRawTransaction(raw)`. The transaction hash is computed locally before sending.
  4. **Ambiguity rule:** a transport error or timeout on broadcast is never blindly retried. Nymlane polls `eth_getTransactionByHash(hash)` / `eth_getTransactionReceipt(hash)` to learn whether the exact same transaction landed.
  5. **Receipt confirmation:** poll `eth_getTransactionReceipt(hash)` until non-null or timeout (bounded overall budget). Verify `status == success`, `from`, `to`, `value`, `blockNumber`.
- **Output.** Transaction hash, status, block number, gas used, effective gas price, from/to/value, explorer URL (`https://testnet.bscscan.com/tx/...`), route evidence.
- **Why mixnet matters.** Broadcasting from the user's IP links an IP to the exact transaction before it is even included in a block. Nonce reads and receipt polling reveal the same link.
- **Latency shape.** Three to several round trips (preflight, broadcast, one or more receipt polls), so end-to-end latency is expected to be the slowest; this is where UX must show progress and set expectations.
- **Faucet constraint.** HackQuest faucet gives 0.001 tBNB per 24h; testnet gas price observed at 0.1 gwei. Default transfer value is 0.00005 tBNB, enough for three direct and three mixnet benchmark runs plus overhead.

## 4. Outbound flow registry

Every destination the runtime can contact, and every clearnet exception. Runtime evidence records the actual host for each request; the report regenerates this table from evidence.

| Flow | Destination | Route | When | Reason if clearnet |
| --- | --- | --- | --- | --- |
| Nym topology bootstrap | `https://validator.nymtech.net` | clearnet | Tunnel setup and possible topology refresh | Nym client must learn mixnet topology before a packet can be sent. Required by the Nym SDK; not application data. |
| Nym gateway connection | `wss://<entry-gateway>:9001` | clearnet | Tunnel setup and tunnel liveness | Entry gateway is the first hop for mixnet packets. It sees the user IP and that Nym is in use, but not destinations or payloads. |
| `balance-sync` | `https://bsc-dataseed.bnbchain.org` | mixnet | User runs flow | — |
| `agent-quote` | `https://bsc-dataseed.bnbchain.org` | mixnet | User runs flow | — |
| `testnet-transfer` | `https://data-seed-prebsc-2-s1.bnbchain.org:8545` | mixnet | User runs flow | — |
| Source-IP echo | `https://api.ipify.org` | mixnet (proof) / clearnet (direct baseline) | Routing report only | The direct sample is the report's clearnet comparison baseline; never used by a user flow. |
| Direct latency baseline | same RPC hosts as flows | clearnet | Routing report only, separate `baseline` phase | Required to compute "with and without the mixnet" medians. Direct transport is disabled in the default shielded runtime and not reachable from a flow. |
| Dashboard static assets | app origin | clearnet | Browser loads the website | The browser must load HTML/JS/CSS from the app origin. No wallet address, RPC payload, or API credential is sent in these requests. Live demo flows are executed by the Node runtime on the server over the mixnet. |

Not contacted by Nymlane: analytics, fonts/CDNs, price APIs, telemetry, error reporting, wallet-connector relays, or any other third-party service. The web dashboard self-hosts its assets. If a later feature needs another host, it must be added here with a route and reason before code lands.

## 5. Bypass prevention and detection

### Layers

1. **Single transport in app code.** Flows receive a `Transport`; the shielded runtime only constructs `MixTransport`, which calls `mixFetch` and enforces HTTPS. No flow imports native `fetch`, `http`, `https`, `net`, `tls`, or `dgram`.
2. **Fail-closed egress guard (app phase).** After tunnel setup, Nymlane replaces `globalThis.fetch`, `http(s).request/get`, `net.connect/createConnection`, and `tls.connect` with guards that throw `BypassBlockedError` before opening anything. Only recorded Nym tunnel hosts are exempt (for tunnel reconnects). This blocks accidental bypass from our code or a dependency that uses these APIs.
3. **Independent detection.** A subscriber on Node's `net.client.socket` diagnostics channel (available in the supported Node versions) records every new TCP connection attempt with the phase in which it opened. During the `app` phase, any host outside the tunnel host set is a bypass: the violation is attached to the run, which is marked failed. Detection does not destroy the socket because Node's connect path is already in flight; the in-process guard above is what stops instrumented APIs before a socket opens.
4. **Positive proof.** One echo service is asked for the source IP through the mixnet and directly. Different addresses prove the routed request did not leave from the clearnet address. Public reports redact real IPs to documentation ranges.
5. **Self-test.** `nymlane guard-selftest` (and the routing report) attempts a direct `fetch` to an RPC host during the app phase and expects it to be blocked with zero socket attempts. The unit test also proves a native connection in the app phase is observed and flagged by the monitor.

### Honest limits

- Node.js diagnostics and our in-process guard cover instrumented JavaScript APIs and `node:net` sockets. They do not see a native addon, a subprocess, or a separate binary making its own packets. This is application-level fail-closed, not a kernel firewall.
- The monitor sees new TCP connections. Reused keep-alive sockets do not appear; Nymlane never opens native HTTP agents in the app phase, so there is no pool to reuse. UDP/QUIC and OS DNS lookups are not shown on `net.client.socket`; Nymlane's flows use none of them directly, and the guard blocks `dgram`.
- Tunnel hosts are allowed after setup because the Nym SDK may refresh topology or reconnect its gateway.
- Nym hides the user's IP from the destination. The IPR exit still sees destination hostnames and ports, and TLS protects payload confidentiality. The destination still sees request content (addresses, quotes, signed transactions), timing, and any application identifiers. Nymlane does not prevent an RPC provider from correlating requests by their content or by timing; it removes the IP linkage that a clearnet request would add.

## 6. Latency and UX strategy

Nym's latency is the privacy mechanism; the product is designed around it rather than against it.

- **Batch independent reads.** One JSON-RPC batch = one HTTPS request = one mixnet round trip. `balance-sync` and `agent-quote` each take one round trip.
- **Warm the tunnel once per process.** Tunnel setup is shown separately in the report and UI. The first request after setup can be slower; measurements record it transparently.
- **Progress over spinners.** The dashboard shows each flow step as queued, in-flight, or confirmed, with elapsed time and tunnel state. UI copy sets expectations in seconds, not milliseconds.
- **No silent cancellation or retry on writes.** `mixFetch` timeout rejects locally but does not cancel the request inside the tunnel, so a timed-out broadcast may still land. Nymlane never auto-rebroadcasts on timeout; it polls the locally computed transaction hash.
- **Report medians.** Routing report uses median of 3 runs per flow per path, direct and mixnet, plus separate tunnel setup time and cold/warm context. Raw evidence is kept locally; published report masks IPs and omits identifying addresses.

## 7. Out of scope (per track + product discipline)

- Onchain address privacy, mixing, or shielded pools.
- Grid trading, MEV-sensitive swaps, bulk uploads, B402 merchant-to-facilitator traffic.
- Mainnet write transactions. Writes are BSC testnet only with a disposable key.
- Mobile native app, browser extension wallet, multi-chain support beyond the BNB stack, token swaps, or custody. The CLI and dashboard do not hold user mainnet keys.
- A hosted RPC proxy that sees plaintext requests. Nymlane's runtime talks to public RPCs directly over the mixnet.

## 8. Milestones (KST dates)

| Date | Milestone | Exit check |
| --- | --- | --- |
| Dec 16 | Product direction + three flows + outbound map (this doc); repo scaffold | Three flows frozen, rubric mapped, guard design reviewed against Nym docs |
| Dec 17–18 | Routing core + egress guard + RPC client + flow 1/2 | Unit tests pass; `balance-sync` and `agent-quote` return real BSC data over mixnet; guard self-test blocks a direct fetch; diagnostics sees zero app connections |
| Dec 19–20 | Flow 3 on BSC testnet + latency harness | Funded disposable key; broadcast + receipt over mixnet; public explorer link; 3-run medians for all flows direct vs mixnet |
| Dec 21 | Routing report generator + dashboard v1 | `reports/routing-report.md` generated from evidence following Nym checklist; dashboard shows flows, route map, IP comparison, latency, receipts |
| Dec 22–28 | Deploy website + public GitHub repo + video script + X draft | Live app URL, public code URL, video and X post drafts |
| Dec 29–Jan 8 | Hardening + polish + judge-proof README | Fresh-clone setup works; report regenerates; screenshots/video final-cut; no secret in repo |
| Jan 9–14 | Final recording, submission, buffer | All four required links live and verified; submitted before Jan 15 23:59 UTC |

## 9. Open risks

- **Façade / faucet funds.** Faucet gives only 0.001 tBNB per 24h. At observed 0.1 gwei testnet gas, six benchmark transfers plus value cost well under that. If gas spikes, reduce benchmark value or number of runs and note it.
- **Mixnet reliability.** Exits can refuse a destination or be slow. Flows fail closed and we report failures honestly; RPC failover (if added) must stay inside the mixnet and be listed in the outbound registry.
- **Hosted demo traffic.** The live dashboard's browser-to-server leg is clearnet by nature (loading the page and clicking a button). The sensitive leg, server-to-BNB-RPC, is mixnet. This is documented in the outbound registry; the report is produced by the CLI/runtime, not simulated in the browser.
- **Prize split.** Nym track's $10,000 allocation among winners is pending; nothing in the build depends on it.
