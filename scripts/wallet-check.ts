import { strict as assert } from 'node:assert';
import { readFile } from 'node:fs/promises';
import { chromium } from 'playwright-core';
import { BSC_MAINNET, BSC_TESTNET } from '../src/bnb/chains.js';

// Exercise the served UI without any credentials or broadcasts.
const browser = await chromium.launch({ channel: 'chrome' });
try {
  const page = await browser.newPage({ viewport: { width: 390, height: 844 } });
  const forbidden = new Set([BSC_MAINNET.rpcUrl, BSC_TESTNET.rpcUrl, 'https://api.ipify.org', 'https://bsc-rpc.publicnode.com'].map(url => new URL(url).host));
  const direct: string[] = [];
  const errors: string[] = [];
  page.on('pageerror', error => errors.push(error.message));
  page.on('requestfinished', req => {
    if (forbidden.has(new URL(req.url()).host)) direct.push(new URL(req.url()).host);
  });
  page.on('websocket', ws => {
    if (forbidden.has(new URL(ws.url()).host)) direct.push(new URL(ws.url()).host);
  });
  const click = (id: string) => page.locator('#' + id).click();
  const wait = async () => {
    await page.waitForSelector('#sync:enabled', { timeout: 160_000 });
    const message = await page.innerText('#message');
    console.log(message);
    assert.equal(await page.innerText('#state'), 'Mixnet', message);
  };
  // Force both startup attempts offline. Recovery must not replace the wallet.
  const topology = 'https://validator.nymtech.net/**';
  await page.route(topology, route => route.abort());
  await page.goto(new URL('/wallet.html', process.argv[2] || 'http://127.0.0.1:8799').href);
  await page.waitForSelector('#address[aria-label]');
  for (let i = 0; i < 5; i++) {
    await click('receive');
    assert(await page.locator('canvas').isVisible());
    await page.keyboard.press('Escape');
    assert(!await page.locator('dialog').isVisible());
  }
  await page.waitForSelector('#sync:enabled', { timeout: 125_000 });
  assert.equal(await page.innerText('#balance'), 'Unavailable');
  const original = await page.innerText('#address');
  await page.unroute(topology);
  await click('sync');
  await wait();
  assert.equal(await page.innerText('#address'), original);
  assert.equal(await page.innerText('#balance'), '0');
  assert.equal(await page.innerText('#nativeAmount'), '0');
  await click('activityTab');
  assert.equal(await page.locator('#activity .item').count(), 0);
  await click('tokensTab');
  await click('send');
  await page.fill('#target', 'bad address');
  await click('submit');
  assert.match(await page.innerText('#error'), /valid nonzero/);
  await page.keyboard.press('Escape');
  await click('quote');
  await click('submit');
  await wait();
  assert.equal(await page.locator('#legs .item').count(), 2);
  await page.keyboard.press('Escape');
  await click('activityTab');
  assert.match(await page.innerText('#activity'), /Mainnet quote/);
  await click('mainnet');
  await wait();
  assert.equal(await page.locator('#assets .item').count(), 3);
  assert.equal(await page.innerText('#nativeUnit'), 'BNB');
  assert.equal(await page.innerText('#nativeAmount'), await page.innerText('#balance'));
  assert(!await page.isVisible('#activityTab'));
  for (const width of [320, 390, 768, 1360]) {
    await page.setViewportSize({ width, height: 900 });
    assert(await page.evaluate('document.documentElement.scrollWidth <= innerWidth'));
  }
  await click('probe');
  await wait();
  assert.equal((await page.innerText('#probes')).match(/ blocked/g)?.length, 5);
  await click('compare');
  await wait();
  const download = page.waitForEvent('download');
  await click('export');
  const report = JSON.parse(await readFile(await (await download).path(), 'utf8'));
  // Visible testnet wallets can refresh while the UI checks run.
  const requests = report.events.filter((event: { route?: string }) => event.route === 'mixnet');
  assert(requests.length >= 3);
  assert(requests.some((event: { flowId: string }) => event.flowId === 'testnet-balance'));
  assert(!JSON.stringify(report).includes('0x0000000000000000'));
  assert.deepEqual(direct, []);
  assert.deepEqual(errors, []);
  console.log('Wallet checks passed');
} finally {
  await browser.close();
}
