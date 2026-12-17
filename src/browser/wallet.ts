import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { balanceRoute, fastConfig } from './balance-route.js';
import { callHost, remoteClient } from './extension/client.js';
import { getAddress, isAddress, zeroAddress, parseUnits, formatUnits, type Address, type Hex } from 'viem';
import QRCode from 'qrcode';
import { seal, unseal } from './vault.js';
import type { createBrowserNymlane, RunEvent, TransferReview } from './sdk.js';

import { installPageGuard, tightenPagePolicy } from './page-guard.js';

const relay = location.protocol === 'chrome-extension:' ? undefined : fastConfig?.relay;
installPageGuard(undefined, relay);
tightenPagePolicy("connect-src 'self'" + (relay ? ' ' + relay : ''));
const el = (id: string) => document.getElementById(id)!;
const text = (id: string, value: string) => { el(id).textContent = value; };
const show = (id: string, visible: boolean) => { el(id).hidden = !visible; };
const short = (s: string) => s.slice(0, 6) + '…' + s.slice(-5);
const field = (id: string) => (el(id) as HTMLInputElement).value.trim();
const dialog = document.querySelector('dialog')!;
const form = document.querySelector('form')!;
const events: object[] = [];
const extension = location.protocol === 'chrome-extension:';
let key = extension ? undefined : generatePrivateKey();
let address: Address = key ? privateKeyToAccount(key).address : zeroAddress;
let watch: Address = '0x000000000000000000000000000000000000dEaD';
let mainnet = false;
let backupFile: string | undefined;

let busy = false;
let signing = false;
let funded = false;
let balanceTask: Promise<void> | undefined;
// Background reads: one at a time, tagged by account/network so late answers are dropped.
let quiet: Promise<void> | undefined;
let epoch = 0;
let pollTimer = 0;
let failures = 0;
let checkedAt = 0;
let shown: { value: string; block: string } | undefined;
let change = '';
let outstanding: Hex | undefined;
let requests = 0;
let toastTimer = 0;
let approval: ((yes: boolean) => void) | undefined;
let action: (() => Promise<void> | void) | undefined;

function toast(message: string) {
  text('toast', message);
  clearTimeout(toastTimer);
  toastTimer = window.setTimeout(() => text('toast', ''), 3000);
}

function status(label: string, message: string, kind = '') {
  text('state', label);
  el('state').dataset.kind = kind;
  text('message', message);
  text('mobileState', kind === 'ok' ? 'Nym connected' : kind === 'bad' ? label + ' / ' + message : label);
  el('mobileState').title = message;
}

function controls(lockLocal = false) {
  for (const btn of document.querySelectorAll<HTMLButtonElement>('[data-net], #test, #mainnet, #watch, #new, #restore')) {
    btn.disabled = busy;
  }
  for (const id of ['account', 'receive', 'backup', 'address']) {
    (el(id) as HTMLButtonElement).disabled = lockLocal;
  }
  (el('send') as HTMLButtonElement).disabled = (busy && !refreshing) || !!outstanding;
}

function download(name: string, data: string) {
  const link = document.createElement('a');
  link.href = URL.createObjectURL(new Blob([data], { type: 'application/json' }));
  link.download = name;
  link.click();
  setTimeout(() => URL.revokeObjectURL(link.href), 1000);
}

function row(title: string, sub: string, value: string, detail = '') {
  const item = document.createElement('div');
  item.className = 'item';
  for (const [heading, description] of [[title, sub], [value, detail]] as const) {
    const group = document.createElement('div');
    const b = document.createElement('b');
    b.textContent = heading;
    const small = document.createElement('small');
    small.textContent = description;
    group.append(b, small);
    item.append(group);
  }
  return item;
}

function log(title: string, value: string, detail: string, hash?: Hex, time?: number) {
  if (extension && !time) return;
  el('activity').querySelector('p')?.remove();
  const item = row(title, new Date(time ?? Date.now()).toLocaleTimeString(), value, detail);
  if (hash) {
    const link = document.createElement('a');
    link.href = 'https://testnet.bscscan.com/tx/' + hash;
    link.target = '_blank';
    link.rel = 'noopener noreferrer';
    link.textContent = 'BscScan ↗';
    link.title = 'Opens outside the mixnet';
    item.firstElementChild!.append(link);
  }
  el('activity').prepend(item);
}

function modal(title: string, fields: string, submit?: string, onSubmit?: typeof action) {
  text('title', title);
  // Only fixed markup is passed here. Addresses and RPC values use textContent.
  el('fields').innerHTML = fields;
  text('error', '');
  text('submit', submit ?? '');
  show('submit', !!submit);
  action = onSubmit;
  if (!dialog.open) dialog.showModal();
  dialog.querySelector('input')?.focus();
}

function dismiss() {
  approval?.(false);
  approval = undefined;
  dialog.close();
  el('fields').replaceChildren();
  action = undefined;
}
el('close').onclick = dismiss;
dialog.oncancel = (event) => { event.preventDefault(); dismiss(); };
form.onsubmit = async (event) => {
  event.preventDefault();
  const current = action;
  if (!current) return;
  action = undefined;
  try { await current(); }
  catch (error) {
    if (dialog.open && !action) {
      text('error', (error as Error).message);
      action = current;
    }
  }
};

let viaRelay = false;
function onEvent(event: RunEvent) {
  if (event.type === 'egress') {
    const { startedAt, flowId, step, route, host, durationMs, status, rpcMethods } = event.event;
    if (flowId === 'testnet-balance') viaRelay = step === 'ohttp' && event.event.ok;
    events.push({ startedAt, flowId, step, route, host, durationMs, status, rpcMethods });
    text('count', String(++requests));
    text('latency', (durationMs / 1000).toFixed(2) + ' s');
  } else if (event.type === 'progress') {
    const { step, status: phase, message } = event.event;
    if (step === 'sign' && phase === 'done' && message?.startsWith('tx=0x')) {
      outstanding = message.slice(3) as Hex;
      text('message', 'Signed locally. Waiting for BSC confirmation…');
      text('pending', 'Transaction ' + outstanding);
      show('pending', true);
    } else if (phase === 'started' && message) text('message', message);
  } else if (event.type === 'result' || event.type === 'error') {
    events.push({ outcome: event.type, ...event.summary });
  }
}

type Client = ReturnType<typeof createBrowserNymlane>;
let client: Pick<Client, 'getTestnetBalance' | 'sendTestnet' | 'getBalance' | 'getQuote' | 'testGuard'>;
let connected = false;
let refreshing = false;
let refreshStarted = 0;
function reportSlowRead() {
  if (!refreshing || performance.now() - refreshStarted < 8000) return;
  const step = connected ? 'Waiting for BSC' : 'Connecting to Nym';
  const seconds = Math.floor((performance.now() - refreshStarted) / 1000);
  balanceState('Not synced', step + ' (' + seconds + 's)');
}
const routeHistory: object[] = [];
const route = balanceRoute(onEvent, routeHistory);
function resetRoute() {
  connected = false;
  route.reset();
}
async function connect() {
  if (connected) return;
  client = extension ? await remoteClient() : await route.connect();
  connected = true;
}

function balanceState(label: string, detail: string) {
  const known = el('balance').hasAttribute('title');
  if (!known) {
    text('balance', label);
    text('nativeAmount', label === 'Unavailable' ? label : '…');
    el('balance').classList.add('pending');
    show('unit', false);
  }
  text('block', known ? 'Last known balance / ' + detail : detail);
}

function routeFailed(error: unknown) {
  return /mixnet request failed|tunnel|reload the page|timed out/i.test(String(error));
}

async function run(label: string, work: () => Promise<string>, lockLocal = true) {
  if (busy) return;
  busy = true;
  controls(lockLocal);
  // Never share the route with a background read while signing or switching.
  if (quiet) await quiet;
  show('reconnect', false);
  try {
    if (!connected) status('Connecting…', 'Opening a private Nym route…');
    const execute = async () => {
      await connect();
      status('Mixnet', label + '…', 'ok');
      return work();
    };
    let summary: string;
    try {
      summary = await execute();
    } catch (error) {
      // Only balance reads can be replayed, never signing or broadcasting.
      if (!refreshing || !navigator.onLine || (connected && !routeFailed(error))) throw error;
      resetRoute();
      balanceState('Not synced', 'First route failed. Connecting again…');
      status('Reconnecting…', 'The first route failed. Trying one more Nym route.');
      summary = await execute();
    }
    status('Mixnet', summary, 'ok');
  } catch (error) {
    const message = (error as Error).message || 'Unable to reach Nym.';
    if (outstanding && signing) {
      log('Unconfirmed transfer', short(outstanding), 'Check before retrying', outstanding);
      status('Unconfirmed', 'Check the transaction on BscScan before sending again. No automatic retry.', 'bad');
    } else {
      const offline = !connected || routeFailed(error);
      if (offline) resetRoute();
      if (refreshing) balanceState('Unavailable', 'Tap Retry to check again');
      if (offline) text('sync', 'Retry');
      status(offline ? 'Offline' : 'Stopped', offline ? 'Nym could not reach BSC. Retry to open a new private route. Your wallet stays in this tab.' : message, 'bad');
      show('reconnect', offline);
    }
  } finally {
    signing = false;
    busy = false;
    if (refreshing && dialog.open && document.getElementById('amount')) text('error', '');
    controls();
  }
}

function selectList(activity: boolean) {
  text('listTitle', activity ? 'Activity' : 'Tokens');
  el('tokensTab').setAttribute('aria-pressed', String(!activity));
  el('activityTab').setAttribute('aria-pressed', String(activity));
  show('nativeToken', !activity);
  show('assets', mainnet && !activity);
  show('activity', activity);
}
el('tokensTab').onclick = () => selectList(false);
el('activityTab').onclick = () => selectList(true);

function renderAccount() {
  epoch++;
  shown = undefined;
  change = '';
  checkedAt = 0;
  text('name', mainnet ? 'Watch only' : 'Test wallet');
  text('address', short(mainnet ? watch : address));
  el('address').setAttribute('aria-label', 'Copy address ' + (mainnet ? watch : address));
  text('balance', 'Loading…');
  el('balance').removeAttribute('title');
  el('balance').removeAttribute('aria-label');
  balanceState('Loading…', 'Checking balance…');
  text('unit', mainnet ? 'BNB' : 'tBNB');
  text('scope', mainnet ? 'BSC Mainnet' : 'This session');
  el('test').setAttribute('aria-pressed', String(!mainnet));
  el('mainnet').setAttribute('aria-pressed', String(mainnet));
  text('nativeUnit', mainnet ? 'BNB' : 'tBNB');
  for (const id of ['send', 'receive', 'activityTab']) show(id, !mainnet);
  show('warning', !mainnet && !backupFile);
  show('watch', mainnet);
  selectList(false);
  el('assets').replaceChildren();
}

function formatAmount(value: string) {
  const [integer, fraction = ''] = value.split('.');
  if (value !== '0' && Number(value) < 0.00000001) return '<0.00000001';
  const digits = fraction.slice(0, integer!.length >= 6 ? 2 : integer === '0' ? 8 : 6).replace(/0+$/, '');
  return BigInt(integer!).toLocaleString('en-US') + (digits ? '.' + digits : '');
}

function balance(value: string, block: string, at = Date.now()) {
  if (shown && BigInt(block) < BigInt(shown.block)) return;
  const display = formatAmount(value);
  if (shown && shown.value !== value) {
    const delta = parseUnits(value, 18) - parseUnits(shown.value, 18);
    const amount = formatAmount(formatUnits(delta < 0n ? -delta : delta, 18)) + ' ' + (mainnet ? 'BNB' : 'tBNB');
    change = (delta > 0n ? '+' : '−') + amount;
    if (delta > 0n && !mainnet) toast('Received ' + amount);
  }
  if (shown && shown.value === value && shown.block !== block) change = '';
  shown = { value, block };
  checkedAt = at;
  failures = 0;
  show('unit', true);
  el('balance').classList.remove('pending');
  text('sync', 'Refresh');
  text('balance', display);
  text('nativeAmount', display);
  el('balance').classList.toggle('long', display.length > 8);
  el('balance').setAttribute('aria-label', value);
  el('balance').title = value;
  text('block', 'Block ' + BigInt(block).toLocaleString('en-US') + (change ? ' / ' + change : ''));
}

// Typing in a dialog, approving or signing pauses polling. The Receive dialog has no inputs, so it keeps polling.
function userWork() {
  return busy || signing || !!approval || !!outstanding || (dialog.open && !!el('fields').querySelector('input'));
}
function schedule(delay = 4000) {
  clearTimeout(pollTimer);
  if (connected && !mainnet && !document.hidden && failures < 3) pollTimer = window.setTimeout(() => void quietRead(), delay);
}
function quietRead() {
  if (quiet) return quiet;
  if (!connected || mainnet || document.hidden) return Promise.resolve();
  if (userWork() || balanceTask) { schedule(); return Promise.resolve(); }
  const tag = epoch, who = address;
  quiet = client.getTestnetBalance(who).then(data => {
    if (tag !== epoch || who !== address || mainnet) return;
    funded = BigInt(data.native.raw) > 0n;
    balance(data.native.formatted, data.blockNumber);
    if (fastConfig) status('Mixnet', viaRelay ? 'Testnet balance via encrypted relay and Nym.' : 'Balances received through Nym.', 'ok');
  }, () => {
    if (tag !== epoch) return;
    // Keep the last real value on screen and say so. Never show a guessed amount.
    if (++failures >= 3) {
      resetRoute();
      status('Offline', 'Refresh to reconnect and check your balance.', 'bad');
      text('sync', 'Retry');
      balanceState('Unavailable', 'Tap Retry to check again');
    } else balanceState('Checking…', 'Checking again shortly');
  }).finally(() => {
    quiet = undefined;
    schedule();
  });
  return quiet;
}
const wake = () => {
  if (document.hidden || mainnet) return;
  if (!connected) {
    if (!userWork() && navigator.onLine && el('sync').textContent === 'Retry') void refresh();
    return;
  }
  if (Date.now() - checkedAt > 1500) void quietRead();
  else schedule();
};
document.addEventListener('visibilitychange', wake);
window.addEventListener('focus', wake);
window.addEventListener('online', wake);

let autoRetries = 0;
let retryTimer: number | undefined;
function refresh() {
  if (quiet && shown && !mainnet) return quiet;
  if (balanceTask) return balanceTask;
  if (busy) return Promise.resolve();
  balanceTask = readBalance().finally(() => { balanceTask = undefined; });
  return balanceTask;
}

async function readBalance() {
  refreshing = true;
  refreshStarted = performance.now();
  const progress = setInterval(reportSlowRead, 1000);
  text('sync', 'Refresh');
  balanceState('Checking…', connected ? 'Reading BSC…' : 'Connecting to Nym…');
  await run('Reading balances', async () => {
    balanceState('Checking…', 'Reading BSC…');
    if (mainnet) {
      const data = await client.getBalance(watch);
      balance(data.native.formatted, data.blockNumber);
      el('assets').replaceChildren(...data.tokens.map(t => row(t.symbol, t.name, formatAmount(t.formatted), 'BEP-20')));
    } else {
      const data = await client.getTestnetBalance(address);
      funded = BigInt(data.native.raw) > 0n;
      balance(data.native.formatted, data.blockNumber);
    }
    return !mainnet && viaRelay ? 'Testnet balance via encrypted relay and Nym.' : 'Balances received through Nym.';
  }, false);
  clearInterval(progress);
  refreshing = false;
  if (!connected) text('sync', 'Retry');
  failures = 0;
  schedule();
  // Open a new route by itself after a dropped one, twice, then leave it to Retry.
  clearTimeout(retryTimer);
  if (connected) autoRetries = 0;
  else if (navigator.onLine && autoRetries < 2) {
    retryTimer = window.setTimeout(() => { if (!userWork() && !connected) void refresh(); }, ++autoRetries * 5000);
  }
}

el('sync').onclick = refresh;
for (const id of ['test', 'mainnet']) el(id).onclick = () => {
  if (mainnet === (id === 'mainnet')) return;
  mainnet = !mainnet;
  renderAccount();
  void refresh();
};

function copy(value: string) {
  void navigator.clipboard.writeText(value).then(() => toast('Address copied'), () => {
    modal('Copy address', '<code id="plain"></code>');
    text('plain', value);
  });
}
el('address').onclick = () => copy(mainnet ? watch : address);
el('receive').onclick = () => {
  modal('Receive tBNB', '<p>BSC Testnet only. Never send real funds. Keep an encrypted backup before funding.</p><canvas aria-label="Testnet address QR code"></canvas><code id="plain"></code>', 'Copy address', () => {
    copy(address);
    dismiss();
  });
  text('plain', address);
  void QRCode.toCanvas(dialog.querySelector('canvas')!, address, { width: 224, margin: 3 });
};

const addressField = '<label>Address<input id="target" name="address" spellcheck="false" required placeholder="0x…" maxlength="42"></label>';
function recipient() {
  const to = field('target');
  if (!isAddress(to) || to === zeroAddress) throw new Error('Enter a valid nonzero BSC address. Check mixed-case spelling.');
  return getAddress(to);
}
el('watch').onclick = () => {
  modal('Watch a mainnet address', addressField + '<p>Read-only. Never paste a private key.</p>', 'View portfolio', () => {
    watch = recipient();
    dismiss();
    renderAccount();
    void refresh();
  });
};

function amountField(unit: string, value: string) {
  return '<label>Amount in ' + unit + '<input id="amount" name="amount" required inputmode="decimal" maxlength="26" value="' + value + '"></label>';
}
function amount() {
  const raw = field('amount');
  if (!/^\d+(\.\d{1,18})?$/.test(raw) || Number(raw) <= 0 || Number(raw) > 100000)
    throw new Error('Enter a positive amount up to 100,000 with at most 18 decimal places.');
  return raw;
}
el('quote').onclick = () => modal('PancakeSwap quote', amountField('BNB', '1') +
  '<p>Mainnet estimate only. No swap or signature.</p>', 'Get quote', () => {
    const input = amount();
    dismiss();
    void run('Checking PancakeSwap V2', async () => {
      const data = await client.getQuote(input);
      modal('For ' + data.amountBnb + ' BNB', '<div id="legs"></div><p id="gas"></p>');
      el('legs').append(...data.quotes.map(q => row(q.tokenOut.symbol, 'PancakeSwap V2', formatAmount(q.amountOutFormatted), 'Estimated output')));
      text('gas', 'Block ' + data.blockNumber + ' / Gas price ' + data.gasPriceGwei + ' gwei');
      log('Mainnet quote', input + ' BNB', 'USDT / CAKE');
      return 'Two PancakeSwap quotes received through Nym.';
    });
  });

function review(tx: TransferReview, origin?: string) {
  return new Promise<boolean>(resolve => {
    approval = resolve;
    modal('Review testnet transfer', '<div id="review"></div><p>Signing happens locally. Addresses and amount will be public on BSC Testnet.</p>', 'Sign and send tBNB', () => {
      approval = undefined;
      dismiss();
      resolve(true);
    });
    if (origin) {
      el('review').append(row('Site', '', origin));
      el('close').focus();
    }
    for (const [label, value] of Object.entries({ From: tx.from, To: tx.to, Amount: tx.amount + ' tBNB',
      Balance: tx.balance + ' tBNB', 'Maximum fee': tx.maxFee + ' tBNB', 'Minimum left': tx.minimumRemaining + ' tBNB' })) {
      el('review').append(row(label, '', value, ''));
    }
    text('message', 'Waiting for your approval. Nothing has been signed.');
  });
}

el('send').onclick = () => {
  modal('Send tBNB', addressField + '<button type="button" id="self">Use my address</button>' + amountField('tBNB', '0.00005') +
    '<p>Test tokens only. Review the fee before signing.</p>' + (extension ? '' : '<p>No tBNB? <a href="/?flow=testnet-transfer#dispatch" target="_blank" rel="noopener">Try the funded server demo</a> in the dashboard.</p>'), 'Review transfer', async () => {
    const to = recipient();
    const amountTbnb = amount();
    // A balance read holds the route. Wait for it instead of failing silently.
    if (busy) {
      text('submit', 'Waiting for balance…');
      await (balanceTask ?? quiet);
      if (!dialog.open || !document.getElementById('target')) return;
      text('submit', 'Review transfer');
    }
    if (busy) throw new Error('Waiting for your balance. Review again when it loads.');
    dismiss();
    void run('Checking fees', async () => {
      signing = true;
      const tx = await client.sendTestnet({ privateKey: key!, to, amountTbnb, confirm: review });
      outstanding = undefined;
      show('pending', false);
      log('Confirmed transfer', tx.value.formatted + ' tBNB', 'Fee ' + tx.fee.formatted + ' tBNB', tx.transactionHash);
      balanceState('Checking…', 'Updating after transfer…');
      modal('Transfer confirmed', '<code id="hash"></code><p id="fee"></p><p><a id="explorer" target="_blank" rel="noopener noreferrer">View on BscScan outside Nym ↗</a></p>');
      text('hash', tx.transactionHash);
      text('fee', 'Block ' + tx.blockNumber + ' / Fee ' + tx.fee.formatted + ' tBNB');
      (el('explorer') as HTMLAnchorElement).href = tx.explorerUrl;
      // The extension host reads and broadcasts the new balance itself.
      if (!extension) window.setTimeout(() => void refresh(), 0);
      return 'Signed locally and confirmed on BSC Testnet.';
    });
  });
  el('self').onclick = () => { (el('target') as HTMLInputElement).value = address; };
};

const keyLifetime = extension
  ? 'Quitting Chrome or reloading the extension clears your key.'
  : 'Closing or reloading this tab clears your key.';
function backup() {
  modal('Back up test wallet', '<p>Save the encrypted file and password separately. ' + keyLifetime + '</p><label>Password<input id="password" type="password" name="password" autocomplete="new-password" minlength="12" required></label><label>Repeat password<input id="repeat" type="password" name="repeat" autocomplete="new-password" required></label>', 'Download encrypted backup', async () => {
    const password = el('password') as HTMLInputElement;
    if (password.value !== (el('repeat') as HTMLInputElement).value) throw new Error('Passwords do not match.');
    const data = extension ? await callHost('backup', password.value) : await seal(key!, password.value);
    if (!password.isConnected) return;
    download('nymlane-' + address.slice(0, 8) + '.json', data);
    backupFile = data;
    if (extension) await callHost('saved');
    show('warning', false);
    dismiss();
    toast('Keep your backup safe');
  });
}
el('backup').onclick = backup;

async function switchWallet(next: Hex, restored?: string) {
  if (extension) {
    await callHost('replace', { key: next, restored: !!restored });
    location.reload();
    return;
  }
  const empty = document.createElement('p');
  empty.textContent = 'No activity this session';
  el('activity').replaceChildren(empty);
  address = privateKeyToAccount(next).address;
  key = next;
  backupFile = restored;
  funded = false;
  outstanding = undefined;
  show('pending', false);
  mainnet = false;
  dismiss();
  renderAccount();
  void refresh();
}

el('account').onclick = () => {
  modal('Manage test wallet', '<p>Only disposable testnet accounts. ' + keyLifetime + '</p><button type="button" id="save">Back up wallet</button><button type="button" id="restore">Restore from file</button><button type="button" id="new">Create new wallet</button>');
  el('save').onclick = backup;
  for (const id of ['new', 'restore']) (el(id) as HTMLButtonElement).disabled = busy;
  el('new').onclick = () => modal('Replace test wallet?', '<p>This will erase the current key. Without a backup you will lose access.</p>', 'Replace wallet', () => switchWallet(generatePrivateKey()));
  el('restore').onclick = () => {
    if (extension && location.pathname === '/popup.html') {
      void chrome.tabs.create({ url: chrome.runtime.getURL('wallet.html#restore') }).then(() => window.close());
      return;
    }
    modal('Restore test wallet', '<p>Restoring replaces the current key. Back it up first.</p><label>Nymlane backup<input id="file" type="file" name="backup" accept=".json" required></label><label>Password<input type="password" autocomplete="current-password" name="password" id="password" required></label>', 'Restore and replace', async () => {
      const input = el('file') as HTMLInputElement;
      const file = input.files?.[0];
      if (!file || file.size > 2048) throw new Error('Choose a Nymlane testnet backup.');
      const password = (el('password') as HTMLInputElement).value;
      const encrypted = await file.text();
      const next = await unseal(encrypted, password);
      if (input.isConnected) await switchWallet(next, encrypted);
    });
  };
};

el('compare').onclick = () => run('Checking exit IP', async () => {
  text('ips', '');
  const { siteSees, mixnetExit, durationMs } = await (client as Client).compareIp();
  const local = siteSees === '127.0.0.1' || siteSees === '::1' || siteSees === '::ffff:127.0.0.1';
  const different = !local && siteSees && mixnetExit ? siteSees !== mixnetExit : null;
  const masked = (ip: string | null) => ip ? (ip.includes(':') ? ip.split(':')[0] + ':…' : ip.split('.').slice(0, 2).join('.') + '.×.×') : 'unavailable';
  text('ips', 'Site sees ' + masked(siteSees) + '\nNym exit ' + masked(mixnetExit));
  events.push({ check: 'IP comparison', different, durationMs });
  if (local) return 'Local preview. Use the hosted site to compare public IPs.';
  if (different !== true) throw new Error('Could not verify a different exit IP.');
  return 'The IP echo service saw a different address.';
});
el('probe').onclick = () => run('Testing five direct connections', async () => {
  text('probes', '');
  const checks = await client.testGuard();
  events.push({ check: 'Direct access', checks });
  const passed = checks.filter(c => c.blocked).length;
  text('probes', checks.map(c => c.api + (c.blocked ? ' blocked' : ' not verified')).join('\n'));
  if (passed !== checks.length) throw new Error('Some protections could not be verified.');
  return `All ${checks.length} direct connection tests were blocked.`;
});
el('export').onclick = async () => {
  const report = extension && connected ? await callHost('evidence') : undefined;
  const evidence = report ? report.evidence : connected && !extension ? (client as Client).evidence() : {
    gatewayHost: null, directHosts: [], blockedAttempts: [], cspViolations: [],
  };
  download('nymlane-route.json', JSON.stringify({
    generatedAt: new Date().toISOString(), scope: 'This tab, wallet requests and manual checks only',
    events, routeHistory: report?.history ?? routeHistory, gateway: evidence.gatewayHost, observedHosts: evidence.directHosts,
    exceptions: [...(fastConfig ? ['Encrypted testnet reads to pinned OHTTP relay'] : []), 'Same-origin wallet assets and IP comparison', 'Nym topology and gateway setup', 'External explorer links only when opened'],
    blockedAttempts: evidence.blockedAttempts.length, policyRefusals: evidence.cspViolations.length,
  }, null, 2));
};
el('reconnect').onclick = refresh;
window.addEventListener('beforeunload', e => {
  if (!extension && (signing || (!backupFile && funded))) {
    e.preventDefault();
    e.returnValue = true;
  }
});

function icon(id: string, path: string, size = 20) {
  el(id).insertAdjacentHTML('afterbegin', '<svg aria-hidden="true" width="' + size + '" height="' + size + '" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="' + path + '"/></svg>');
}
icon('send', 'M5 19 19 5M6 5h13v13');
icon('receive', 'M19 5 5 19M5 6v13h13');
icon('quote', 'M3 8h17l-4-4M21 16H4l4 4');
async function answerRequest() {
  const question = () => chrome.runtime.sendMessage({ type: 'question' }).catch(() => null);
  const data = await question();
  if (!data) return window.close();
  const timer = setInterval(async () => { if (!await question()) window.close(); }, 15000);
  const ok = data.review ? await review(data.review, data.origin) : await new Promise<boolean>(resolve => {
    approval = resolve;
    modal(data.title, '<p id="origin"></p><code id="sender"></code><p id="detail"></p><button id="reject" type="button">Reject</button>', data.button, () => {
      approval = undefined;
      dismiss();
      resolve(true);
    });
    text('origin', data.origin);
    text('sender', data.address);
    text('detail', data.detail);
    if (data.button === 'Sign message') {
      const warning = document.createElement('p');
      warning.textContent = 'Only sign a message you recognize. A signature can authorize actions outside this wallet.';
      el('detail').before(warning);
    }
    el('reject').onclick = dismiss;
    el('reject').focus();
  });
  clearInterval(timer);
  await chrome.runtime.sendMessage({ type: 'answer', ok }).catch(() => {});
  window.close();
}

function activity(items: { title: string; value: string; detail: string; hash?: Hex; time: number }[]) {
  if (!items.length) return;
  el('activity').replaceChildren();
  for (const item of [...items].reverse()) log(item.title, item.value, item.detail, item.hash, item.time);
}

async function init() {
  let cached: { viaRelay?: boolean; value: string; block: string; address?: Address; checkedAt?: number } | undefined;
  if (extension) {
    if (location.pathname === '/approve.html') return answerRequest();
    show('compare', false);
    el('warning').firstChild!.textContent = 'Testnet only. ';
    el('warning').lastChild!.textContent = ' before funding or ending this session.';
    document.querySelector<HTMLAnchorElement>('.brand')!.removeAttribute('href');
    document.querySelector<HTMLAnchorElement>('nav a:not(.brand)')!.remove();
    el('main').inert = true;
    document.querySelector('header')!.inert = true;
    const state = await callHost('state');
    address = state.address;
    backupFile = state.backedUp ? 'saved' : undefined;
    outstanding = state.outstanding;
    if (outstanding) { text('pending', 'Check transaction ' + outstanding); show('pending', true); }
    activity(state.activity);
    cached = state.lastBalance;
    viaRelay = !!cached?.viaRelay;
    show('disconnect', state.connected);
    el('disconnect').onclick = () => callHost('disconnect');
    chrome.runtime.onMessage.addListener((msg, sender) => {
      if (sender.url !== chrome.runtime.getURL('host.html')) return;
      if (msg.type === 'route-event') onEvent(msg.data);
      if (msg.type === 'activity') {
        activity(msg.data);
        if (msg.data[0]?.hash && msg.data[0].hash === outstanding) {
          outstanding = undefined;
          show('pending', false);
        }
      }
      if (msg.type === 'balance-updated' && msg.data.address === address && !mainnet && msg.data.checkedAt >= checkedAt) {
        funded = parseUnits(msg.data.value, 18) > 0n;
        balance(msg.data.value, msg.data.block, msg.data.checkedAt);
        schedule();
      }
      if (msg.type === 'balance-invalidated' && msg.data.address === address && !mainnet) balanceState('Checking…', 'Updating after transfer…');
      if (msg.type === 'sites-changed') show('disconnect', msg.connected);
      if (msg.type === 'account-changed') location.reload();
    });
    el('main').inert = false;
    document.querySelector('header')!.inert = false;
  }
  renderAccount();
  if (cached && (!cached.address || cached.address === address)) balance(cached.value, cached.block, cached.checkedAt ?? 0);
  if (extension && location.hash === '#restore') {
    history.replaceState(null, '', location.pathname);
    el('account').click();
    el('restore').click();
    dialog.addEventListener('close', () => void refresh(), { once: true });
    return;
  }
  await refresh();
}
void init().catch(() => {
  status('Unavailable', 'Reopen the wallet to reconnect.', 'bad');
  balanceState('Unavailable', 'Reopen the wallet');
});
