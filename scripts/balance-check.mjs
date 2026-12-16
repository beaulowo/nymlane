// Exercise the packaged wallet in an isolated profile. Only the test copy has a
// simulated network frame. It has no Nym worker and cannot sign or broadcast.
import assert from 'node:assert/strict';
import { cp, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { chromium } from 'playwright-core';

const dir = await mkdtemp(join(tmpdir(), 'nymlane-balance-'));
let context;
try {
  await cp('dist/nymlane-extension', dir, { recursive: true });
  await rm(join(dir, 'nym-worker.js'));
  await writeFile(join(dir, 'browser/route.js'), `
    let sent = false;
    window.createBrowserNymlane = () => ({
      connect: async () => {},
      async getTestnetBalance(address) {
        const n = Number(localStorage.getItem('reads') || 0) + 1;
        localStorage.setItem('reads', String(n));
        if (n === 1) {
          await new Promise(resolve => setTimeout(resolve, 8400));
          throw new Error('Mixnet request failed: simulated timeout');
        }
        await new Promise(resolve => setTimeout(resolve, 250));
        const value = sent ? '1' : localStorage.getItem('deposit') ? '3' : '2';
        return { address, blockNumber: String(sent ? 200 + n : 100 + n),
          native: { formatted: value, raw: value + '000000000000000000' } };
      },
      async sendTestnet({ to, confirm }) {
        if (!await confirm({ from: to, to, amount: '2', balance: '3', maxFee: '0', minimumRemaining: '1' }))
          throw new Error('Transfer cancelled before signing.');
        sent = true;
        return { blockNumber: '200', transactionHash: '0x' + 'a'.repeat(64),
          value: { formatted: '2' }, fee: { formatted: '0' } };
      },
    });
  `);
  context = await chromium.launchPersistentContext('', {
    channel: 'chromium', args: ['--disable-extensions-except=' + dir, '--load-extension=' + dir],
  });
  const worker = context.serviceWorkers()[0] ?? await context.waitForEvent('serviceworker');
  const wallet = await context.newPage();
  await wallet.goto(new URL('popup.html', worker.url()).href);
  await wallet.setViewportSize({ width: 400, height: 590 });
  const waitFor = (amount, timeout) => wallet.waitForFunction(value =>
    document.querySelector('#balance').textContent === value &&
    document.querySelector('#nativeAmount').textContent === value, amount, { timeout });
  await wallet.waitForSelector('#address[aria-label]');
  const original = await wallet.getAttribute('#address', 'aria-label');
  await waitFor('2', 15000);
  assert.equal(await wallet.getAttribute('#address', 'aria-label'), original);
  assert.equal(await wallet.evaluate(() => localStorage.getItem('reads')), '2');
  await wallet.reload();
  await waitFor('2', 2000);
  assert(await wallet.isEnabled('#send'));
  await wallet.waitForSelector('#sync:enabled');
  await wallet.evaluate(() => localStorage.setItem('deposit', 'true'));
  await wallet.click('#receive');
  await waitFor('3', 10000);
  assert.match(await wallet.innerText('#block'), /[+]1 tBNB/);
  const prior = await wallet.innerText('#block');
  await wallet.waitForFunction(before => {
    const block = document.querySelector('#block').textContent;
    return block.startsWith('Block ') && block !== before;
  }, prior, { timeout: 10000 });
  assert(await wallet.isVisible('canvas'));
  await wallet.keyboard.press('Escape');
  await wallet.click('#send');
  await wallet.click('#self');
  await wallet.fill('#amount', '2');
  await wallet.click('#submit');
  await wallet.waitForSelector('#review');
  await wallet.click('#submit');
  await waitFor('1', 2500);
  assert.match(await wallet.innerText('#block'), /Block 2/);
  console.log('Simulated incoming balance, receive dialog refresh and post-confirmation refresh passed');
} finally {
  await context?.close();
  await rm(dir, { recursive: true, force: true });
}
