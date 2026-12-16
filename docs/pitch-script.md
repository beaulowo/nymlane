# Nymlane pitch video script

Final length 3:22. Narration is ElevenLabs text to speech, one clip per scene. The narration text is written for speech (for example "BSC Scan").

## 1. Problem · example of what an RPC provider can log

When your wallet checks a balance on BNB Chain, the request goes to an RPC provider. That provider sees your address, and it also sees your IP. So if you check a few wallets from the same laptop, whoever runs the RPC can tie them together. Trading bots have it worse, because the quotes they ask for, and when they ask, give away what they're about to do.

## 2. Product · hero lane map (mixnet path, direct route blocked)

I built Nymlane to deal with that. It sends all of that RPC traffic through the Nym mixnet instead. And if the mixnet isn't available, the request just doesn't go out. It never quietly falls back to a normal connection.

## 3. Live demo · Live runner: balance-sync, then agent-quote, Mixnet log

This is the dashboard, running on my server right now. I'll start with a balance sync on BSC mainnet. It's one batched request through the mixnet, and it brings back the latest block, the BNB balance, the nonce, and a few token balances. That usually takes about a second. Now the agent flow. It asks PancakeSwap for two quotes, BNB to USDT and BNB to Cake. On the right, you can see each request as it goes out, and which route it took.

## 4. Writes · Recorded BNB Chain results: testnet transfer, then its BscScan page

It works for transactions too. On testnet, Nymlane signs the transaction locally, sends it through the mixnet, and waits for the receipt. If sending times out, it doesn't just send it again. It checks by hash first, so you don't end up with a duplicate. This is that transaction on BSC Scan.

## 5. Proof · routing report, one part per beat

To be honest, sending RPC calls through a mixnet isn't a new idea. What I wanted was a way to show that nothing leaks around it. So the benchmark writes this routing report.

*(report band 9/9, then open Bypass tests)* First, once the tunnel is up, Nymlane blocks direct network access from the process. That covers fetch, HTTP, raw sockets, TLS, WebSockets and UDP. The benchmark then tries nine direct calls, most of them to the same BNB endpoints, and all nine get blocked.

*(App TCP attempts 0, out-of-tunnel violations 0, 27 app requests via Nym)* Second, a separate check listens to Node's socket events. If the app opens a new connection outside the tunnel, the run fails. In this report, the app opened no new connections, there were no violations, and all twenty-seven requests went through Nym.

*(Source IP comparison)* Then the source IP. I asked the same echo service for my IP twice, once directly and once through the mixnet, and got two different addresses back. So the provider sees the mixnet exit, not my server.

*(Median latency)* It does cost some speed. Reads took a bit under a second longer, and a transfer took about two seconds longer.

*(Network flow map)* Down here is every destination in the project. Anything that skips the mixnet is listed with a reason. For the app's own traffic, that's just Nym's network lookup and the entry gateway, which you need to get onto the mixnet at all. The rest is the benchmark's direct comparison, and loading this page.

## 6. Close · Privacy limits, then URL and GitHub

There's also a section on what this doesn't hide, like what the RPC provider and the Nym gateways can still see. The code is on GitHub with thirty-eight tests, and you can rerun the benchmark and rebuild the report yourself. The links are on screen. Thanks for watching.

---

On screen at the end: https://nymlane.0x39.tech · github.com/beaulowo/nymlane
