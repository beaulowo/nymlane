import { strict as assert } from 'node:assert';
import { resolve } from 'node:path';
import { chromium } from 'playwright-core';

const dir = resolve(process.argv[3] || 'dist/nymlane-extension');
const context = await chromium.launchPersistentContext('', {
  channel: 'chromium',
  args: ['--disable-extensions-except=' + dir, '--load-extension=' + dir],
});
const url = new URL('/connect.html', process.argv[2] || 'http://127.0.0.1:8799');
const errors = [];
context.on('page', page => page.on('pageerror', e => errors.push(e.message)));
try {
  const page = await context.newPage();
  await page.goto(url.href);
  const rpc = (method, params = []) => page.evaluate(async args => {
    try { return await window.ethereum.request(args); }
    catch (error) { return error.code; }
  }, { method, params });
  assert.deepEqual(await rpc('eth_accounts'), []);
  assert.equal(await rpc('eth_chainId'), '0x61');
  assert.equal(await rpc('eth_sign'), 4200);
  assert.equal(await rpc('personal_sign'), 4900);
  // A toolbar popup has no tab frameId. Exercise the real action before opening any wallet tab.
  const worker = context.serviceWorkers()[0] ?? await context.waitForEvent('serviceworker');
  const popupURL = new URL('popup.html', worker.url()).href;
  const cdp = await context.newCDPSession(page);
  async function toolbar() {
    await worker.evaluate(() => chrome.action.openPopup());
    const target = (await cdp.send('Target.getTargets')).targetInfos.find(t => t.url === popupURL);
    assert(target);
    const { sessionId } = await cdp.send('Target.attachToTarget', { targetId: target.targetId });
    const info = new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('No wallet in toolbar popup')), 12000);
      const receive = event => {
        if (event.sessionId !== sessionId) return;
        const data = JSON.parse(event.message);
        if (data.id !== 1) return;
        clearTimeout(timer);
        cdp.off('Target.receivedMessageFromTarget', receive);
        resolve(data.result.result.value);
      };
      cdp.on('Target.receivedMessageFromTarget', receive);
    });
    await cdp.send('Target.sendMessageToTarget', {sessionId, message: JSON.stringify({
      id: 1, method: 'Runtime.evaluate', params: { awaitPromise: true, returnByValue: true,
        expression: `new Promise(resolve => {
          const timer = setInterval(() => {
            const address = document.querySelector('#address')?.textContent;
            if (address?.startsWith('0x')) { clearInterval(timer); resolve(address); }
          }, 50);
        })` },
    })});
    const address = await info;
    await cdp.send('Target.closeTarget', {targetId: target.targetId});
    await page.bringToFront();
    return address;
  }
  const first = await toolbar();
  const hostId = () => worker.evaluate(async () => (await chrome.runtime.getContexts({
    documentUrls: [chrome.runtime.getURL('host.html')],
  }))[0]?.documentId);
  const host = await hostId();
  assert(host);
  assert.equal(await toolbar(), first);
  assert.equal(await hostId(), host);
  console.log('Toolbar popup reopens with the same account and background document');
  const opened = context.waitForEvent('page');
  await page.click('#send');
  let wallet = await opened;
  await wallet.waitForSelector('#origin');
  assert.equal(await wallet.innerText('#origin'), url.origin);
  await wallet.close();
  await page.waitForSelector('#send:enabled');
  assert.equal(await rpc('personal_sign'), 4100);
  assert.deepEqual(await rpc('eth_accounts'), []);
  const nextWindow = async button => {
    const opened = context.waitForEvent('page');
    await page.click(button);
    return opened;
  };
  wallet = await nextWindow('#send');
  await wallet.waitForSelector('#origin');
  await wallet.click('#submit');
  await page.waitForSelector('#sign:visible');
  const [address] = await rpc('eth_accounts');
  assert.equal(await page.innerText('#owner'), address);
  assert.equal(first, address.slice(0,6) + '…' + address.slice(-5));
  const other = await context.newPage();
  await other.goto(url.href);
  assert.deepEqual(await other.evaluate(() => window.ethereum.request({ method: 'eth_accounts' })), []);
  await other.close();
  wallet = await nextWindow('#sign');
  await wallet.waitForSelector('#detail');
  assert.equal(await wallet.textContent('#detail'), await page.textContent('#challenge'));
  await wallet.setViewportSize({ width: 420, height: 560 });
  for (const id of ['reject', 'submit']) {
    assert(await wallet.locator('#' + id).evaluate(element => {
      const box = element.getBoundingClientRect();
      return box.bottom <= innerHeight && box.top >= 0 && box.right <= innerWidth && box.left >= 0;
    }));
  }
  await wallet.screenshot({path:'dist/approval-check.png'});
  await wallet.click('#reject');
  await page.waitForSelector('#sign:enabled');
  assert.match(await page.innerText('#feedback'), /cancelled/);
  wallet = await nextWindow('#sign');
  await wallet.waitForSelector('#detail');
  await wallet.click('#submit');
  await page.waitForSelector('#verified:not(:empty)');
  console.log('Origin, document isolation, connection, rejection and signature verification passed');
  await page.click('#read');
  await page.waitForSelector('#read:enabled', { timeout: 190_000 });
  assert.equal(await page.innerText('#funds'), '0 tBNB', await page.innerText('#feedback'));
  assert.equal(await rpc('eth_sendTransaction', [{ from: address, to: address, chainId: '0x38', value: '0x1' }]), -32602);
  async function popup() {
    const view = await context.newPage();
    await view.setViewportSize({width:400,height:590});
    await view.goto(popupURL);
    await view.waitForFunction(() => document.querySelector('#address').textContent.startsWith('0x'));
    await view.click('#receive');
    assert.equal(await view.innerText('#plain'), address);
    await view.click('#close');
    return view;
  }
  wallet = await popup();
  await wallet.close();
  wallet = await popup();
  await wallet.waitForSelector('#sync:enabled', { timeout: 120000 });
  assert.equal(await wallet.innerText('#balance'),'0');
  assert.equal(await wallet.innerText('#nativeAmount'), '0');
  assert.equal(await wallet.innerText('#nativeUnit'), 'tBNB');
  await wallet.screenshot({path:'dist/popup-check.png'});
  await wallet.click('#activityTab');
  assert.match(await wallet.innerText('#activity'), /Message signed/);
  assert.equal(await wallet.locator('#activity .item').count(), 1);
  await wallet.click('#tokensTab');
  assert(await wallet.isVisible('#nativeToken'));
  const expanded = context.waitForEvent('page');
  await wallet.click('#expand');
  wallet = await expanded;
  await wallet.click('#receive');
  assert.equal(await wallet.innerText('#plain'),address);
  await wallet.click('#close');
  await wallet.click('#disconnect');
  await page.waitForSelector('#sign', { state: 'hidden' });
  assert.deepEqual(await rpc('eth_accounts'), []);
  assert.deepEqual(errors, []);
  console.log('Live mixnet balance, wrong-chain refusal and disconnect passed');
} finally {
  await context.close();
}
