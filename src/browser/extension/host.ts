import { privateKeyToAccount } from 'viem/accounts';
import { toHex, type Hex, type Address } from 'viem';
import { balanceRoute } from '../balance-route.js';
import { enableProvider } from './wallet.js';
import { seal } from '../vault.js';
import type { TransferReview } from '../sdk.js';

const send = (type: string, data?: unknown) => chrome.runtime.sendMessage({ type, data });
let key: Hex = await send('session-key');
let account = privateKeyToAccount(key);
let backedUp = false;
let outstanding: Hex | undefined;
let transferring = false;
let viaRelay = false;
let lastBalance: { viaRelay: boolean; address: Address; value: string; block: string; checkedAt: number } | undefined;
let minimumBlock = 0n;
const history: object[] = [];
const activity: object[] = [];
const route = balanceRoute(event => {
  if (event.type === 'egress' && event.event.flowId === 'testnet-balance') viaRelay = event.event.step === 'ohttp' && event.event.ok;
  if (event.type === 'progress' && event.event.step === 'sign' && event.event.message?.startsWith('tx=0x')) {
    outstanding = event.event.message.slice(3) as Hex;
  }
  void send('route-event', event).catch(() => {});
}, history);
let connection: ReturnType<typeof route.connect> | undefined;
function connect() {
  return connection ??= route.connect().catch(error => { connection = undefined; throw error; });
}
let queue = Promise.resolve();
function serial<T>(work: () => Promise<T>) {
  const result = queue.then(work);
  queue = result.then(() => {}, error => {
    if (/mixnet request failed|tunnel|reload the page|timed out/i.test(error.message)) {
      route.reset();
      connection = undefined;
    }
  });
  return result;
}
function record(title: string, value: string, detail: string, hash?: Hex) {
  activity.unshift({ title, value, detail, hash, time: Date.now() });
  activity.length = Math.min(activity.length, 50);
  void send('activity', activity).catch(() => {});
}
// A popup, expanded tab and dApp may all open during the same cold start.
let reading: { address: Address; promise: ReturnType<typeof readBalance> } | undefined;
function balance(address: Address) {
  if (reading?.address === address) return reading.promise;
  const promise = serial(async () => {
    if (account.address !== address) throw new Error('Wallet changed. Reopen the wallet.');
    return readBalance(address);
  }).finally(() => {
    if (reading?.promise === promise) reading = undefined;
  });
  reading = { address, promise };
  return promise;
}
async function readBalance(address: Address) {
  const data = await (await connect()).getTestnetBalance(address);
  if (data.address !== account.address || BigInt(data.blockNumber) < minimumBlock) {
    throw new Error('Waiting for a current balance from BSC.');
  }
  minimumBlock = BigInt(data.blockNumber);
  lastBalance = { viaRelay, address, value: data.native.formatted, block: data.blockNumber, checkedAt: Date.now() };
  void send('balance-updated', lastBalance).catch(() => {});
  return data;
}
async function transfer(to: Address, amountTbnb: string, confirm: (tx: TransferReview) => Promise<boolean>) {
  if (outstanding || transferring) throw new Error('Check the pending transfer before sending again.');
  transferring = true;
  try {
    const result = await (await connect()).sendTestnet({ privateKey: key, to, amountTbnb, confirm });
    outstanding = undefined;
    lastBalance = undefined;
    minimumBlock = BigInt(result.blockNumber);
    void send('balance-invalidated', { address: account.address }).catch(() => {});
    // Queue after the current transfer. Awaiting the queue from inside it would deadlock.
    void balance(account.address).catch(() => {});
    record('Confirmed transfer', result.value.formatted + ' tBNB', 'Fee ' + result.fee.formatted + ' tBNB', result.transactionHash);
    return result;
  } finally { transferring = false; }
}
const sites = enableProvider({
  account: () => account.address,
  available: () => !transferring,
  approve: (title, origin, detail, button) => send('ask', { title, origin, detail, button, address: account.address }),
  sign: async (message, origin) => {
    const signature = await account.signMessage({ message });
    record('Message signed', new URL(origin).host, 'Off-chain');
    return signature;
  },
  getBalance: async () => {
    const address = account.address;
    const data = await balance(address).catch(error => {
      if (connection || !navigator.onLine || account.address !== address) throw error;
      return balance(address);
    });
    return toHex(BigInt(data.native.raw));
  },
  send: (to, amount, origin, active) => serial(async () => {
    const tx = await transfer(to, amount, async review => await send('ask', { origin, review }) === true && await active());
    return tx.transactionHash;
  }),
});

const views = ['wallet.html', 'popup.html'].map(name => chrome.runtime.getURL(name));
chrome.runtime.onMessage.addListener((msg, sender, respond) => {
  if (sender.id !== chrome.runtime.id || !views.includes(sender.url?.split('#')[0] ?? '') || msg?.type !== 'host') return;
  const { method, arg } = msg;
  const handle = async () => {
    if (method === 'state') return { address: account.address, backedUp, activity, outstanding, lastBalance, connected: sites.connected() };
    if (method === 'disconnect') { sites.revoke(); return; }
    if (msg.address !== account.address) throw new Error('Wallet changed. Reopen the wallet.');
    if (method === 'balance') return balance(account.address);
    if (method === 'connect') return connect().then(() => undefined);
    if (method === 'backup') return seal(key, arg);
    if (method === 'saved') { backedUp = true; return; }
    return serial(async () => {
      if (msg.address !== account.address) throw new Error('Wallet changed. Reopen the wallet.');
      if (method === 'replace') {
        if (sites.busy() || outstanding) throw new Error('Finish pending requests first.');
        const next = privateKeyToAccount(arg.key);
        await chrome.runtime.sendMessage({ type: 'session-key', key: arg.key });
        sites.revoke();
        key = arg.key;
        account = next;
        backedUp = !!arg.restored;
        activity.length = 0;
        minimumBlock = 0n;
        lastBalance = undefined;
        void send('account-changed', account.address).catch(() => {});
        return;
      }
      const client = await connect();
      switch (method) {
        case 'evidence': return { evidence: client.evidence(), history };
        case 'mainnet': return client.getBalance(arg);
        case 'quote': {
          const quote = await client.getQuote(arg);
          record('Mainnet quote', arg + ' BNB', 'USDT / CAKE');
          return quote;
        }
        case 'probe': return client.testGuard();
        case 'send': return transfer(arg.to, arg.amount, async review => {
          const approved = await chrome.runtime.sendMessage({ type: 'review', id: arg.id, review }).catch(() => false);
          return approved === true;
        });
        default: throw new Error('Unsupported wallet action.');
      }
    });
  };
  void handle().then(result => respond({ result }), error => respond({ error: error.message }));
  return true;
});

// Closing the popup must not abandon recovery. Reuse any route already being
// opened by a visible client, and never retry a transfer or a replaced account.
const initialAddress = account.address;
void balance(initialAddress).catch(async () => {
  if (!navigator.onLine || connection || account.address !== initialAddress) return;
  await balance(initialAddress);
}).catch(() => {});
