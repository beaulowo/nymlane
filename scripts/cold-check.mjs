// Include installation work before the popup loads. A fresh Chromium profile
// on each run prevents a prior session's key, cached balance or route from helping.
import assert from 'node:assert/strict';
import { resolve } from 'node:path';
import { performance } from 'node:perf_hooks';
import { chromium } from 'playwright-core';

const dir = resolve(process.argv[2] || 'dist/nymlane-extension');
const count = Number(process.argv[3] || 3);
if (!Number.isSafeInteger(count) || count < 1) throw new Error('Expected a positive run count.');
const expectRelay = process.argv.includes('--relay');
const samples = [];
for (let i = 0; i < count; i++) {
  const start = performance.now();
  const context = await chromium.launchPersistentContext('', {
    channel: 'chromium',
    args: ['--disable-extensions-except=' + dir, '--load-extension=' + dir],
  });
  try {
    const worker = context.serviceWorkers()[0] ?? await context.waitForEvent('serviceworker');
    const page = context.pages()[0];
    await page.goto(new URL('popup.html', worker.url()).href);
    await page.waitForFunction(() => {
      const balance = document.getElementById('balance');
      return balance.title || balance.textContent === 'Unavailable';
    }, null, { timeout: 125_000 });
    const elapsedMs = Math.round(performance.now() - start);
    assert.equal(await page.locator('#balance').getAttribute('title'), '0', 'No verified zero for fresh account');
    const info = await page.evaluate(async () => {
      const { result: state } = await chrome.runtime.sendMessage({ type: 'host', method: 'state' });
      const { result } = await chrome.runtime.sendMessage({ type: 'host', method: 'evidence', address: state.address });
      return {
        history: result.history, rpc: document.getElementById('latency').textContent,
        gateway: !!result.evidence.gatewayHost,
        viaRelay: !!state.lastBalance.viaRelay,
        directRpc: [...result.evidence.directHosts, ...result.evidence.tunnelHosts].some(h => h.endsWith('.bnbchain.org')),
        block: state.lastBalance.block, correctAccount: state.lastBalance.address === state.address,
      };
    });
    assert.equal(info.correctAccount, true);
    assert.equal(info.viaRelay, expectRelay, 'Unexpected balance route');
    if (expectRelay) {
      assert.equal(info.gateway, false, 'Unexpected local tunnel');
      assert(info.history.some(item => item.via === 'ohttp' && item.ok));
    } else assert.equal(info.gateway, true);
    assert.equal(info.directRpc, false);
    assert(BigInt(info.block) > 0n);
    samples.push(elapsedMs);
    console.log(JSON.stringify({ run: i + 1, elapsedMs, ok: true, ...info }));
  } catch (error) {
    console.log(JSON.stringify({ run: i + 1, elapsedMs: Math.round(performance.now() - start),
      ok: false, error: error.message.split('\n')[0] }));
  } finally {
    await context.close();
  }
}
samples.sort((a, b) => a - b);
const middle = Math.floor(samples.length / 2);
const medianMs = samples.length ? (samples[middle] + samples[Math.floor((samples.length - 1) / 2)]) / 2 : null;
console.log({ success: samples.length, count, medianMs });
if (samples.length !== count) process.exitCode = 1;
