// Exercise a fresh Chrome profile without ever submitting a transaction.
import assert from 'node:assert/strict';
import { chromium } from 'playwright-core';

const base = process.argv[2] || 'http://127.0.0.1:8810';
const relay = process.argv[3] || 'http://127.0.0.1:8811/ohttp';
const browser = await chromium.launch({ channel: 'chrome' });
try {
  const page = await browser.newPage();
  const envelopes = [];
  const leaks = [];
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  page.on('request', request => {
    const url = new URL(request.url());
    if (url.href === relay && request.method() === 'POST') envelopes.push(request);
    else if (url.protocol.startsWith('http') && url.origin !== new URL(base).origin) leaks.push(url.hostname);
  });
  const start = performance.now();
  await page.goto(new URL('/wallet.html', base).href);
  await page.waitForFunction(() => document.getElementById('balance').title, null, { timeout: 30000 });
  const elapsedMs = Math.round(performance.now() - start);
  assert.equal(await page.getAttribute('#balance', 'title'), '0');
  await page.waitForSelector('#sync:enabled');
  assert.match(await page.innerText('#message'), /encrypted relay/i);
  const address = (await page.getAttribute('#address', 'aria-label')).split(' ').at(-1);
  assert.match(address, /^0x[0-9a-f]{40}$/i);
  const before = await page.innerText('#block');
  await page.click('#sync');
  await page.waitForFunction(old => {
    const text = document.getElementById('block').textContent;
    return text.startsWith('Block ') && text !== old;
  }, before, { timeout: 20000 });
  assert(envelopes.length >= 2);
  for (const request of envelopes) {
    const headers = await request.allHeaders();
    assert.equal(headers['content-type'], 'message/ohttp-req');
    assert(!headers.cookie && !headers.authorization && !headers.referer);
    const bytes = request.postDataBuffer();
    assert(bytes?.length && !bytes.toString().toLowerCase().includes(address.toLowerCase()));
  }
  assert(!envelopes[0].postDataBuffer().equals(envelopes[1].postDataBuffer()));
  assert.deepEqual(errors, []);
  assert.deepEqual(leaks, []);
  console.log({ elapsedMs, before, after: await page.innerText('#block'), encryptedRequests: envelopes.length });
} finally {
  await browser.close();
}
