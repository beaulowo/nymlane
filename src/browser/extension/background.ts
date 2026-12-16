import { generatePrivateKey } from 'viem/accounts';

const host = chrome.runtime.getURL('host.html');
const approval = chrome.runtime.getURL('approve.html');
let starting: Promise<void> | undefined;
async function startHost() {
  if ((await chrome.runtime.getContexts({ documentUrls: [host] })).length) return;
  await chrome.offscreen.createDocument({
    url: host, reasons: [chrome.offscreen.Reason.WORKERS],
    justification: 'Keep the Nym mixnet worker connected between wallet popup visits.',
  });
}

function ensureHost() {
  return starting ??= startHost().finally(() => { starting = undefined; });
}
function prepareWallet() {
  // A failed warmup must not prevent opening the popup offline.
  void ensureHost().catch(() => {});
}
chrome.runtime.onInstalled.addListener(prepareWallet);
chrome.runtime.onStartup.addListener(prepareWallet);

let pending: { tab?: number; id: string; data: unknown; finish: (ok: boolean) => void } | undefined;
async function ask(data: unknown) {
  if (pending) return false;
  const id = crypto.randomUUID();
  return new Promise<boolean>(resolve => {
    const finish = (ok: boolean) => {
      if (pending?.id !== id) return;
      pending = undefined;
      clearTimeout(timeout);
      resolve(ok);
    };
    const timeout = setTimeout(() => finish(false), 120000);
    pending = { id, data, finish };
    void chrome.windows.create({ url: approval + '#' + id, type: 'popup', width: 440, height: 640, focused: true })
      .then(win => {
        if (pending?.id !== id) return;
        pending.tab = win?.tabs?.[0]?.id;
        if (!pending.tab) finish(false);
      }, () => finish(false));
  });
}
chrome.tabs.onRemoved.addListener(tab => { if (pending?.tab === tab) pending.finish(false); });

chrome.runtime.onMessage.addListener((msg, sender, respond) => {
  if (sender.id !== chrome.runtime.id) return;
  const url = sender.url?.split('#')[0];
  if (msg?.type === 'open-wallet' && (sender.frameId === 0 || url === chrome.runtime.getURL('popup.html'))) {
    void ensureHost().then(() => respond(true), () => respond(false));
    return true;
  }
  if (url === host) {
    if (msg.type === 'session-key') {
      void (async () => {
        const key = msg.key ?? (await chrome.storage.session.get('key')).key ?? generatePrivateKey();
        await chrome.storage.session.set({ key });
        respond(key);
      })();
      return true;
    }
    if (msg.type === 'notify-site') {
      void chrome.tabs.sendMessage(msg.tab, { type: msg.event }, { documentId: msg.documentId })
        .then(respond, () => respond(false));
      return true;
    }
    if (msg.type === 'ask') {
      void ask(msg.data).then(respond);
      return true;
    }
  }
  if (url === approval && pending && sender.url === approval + '#' + pending.id && sender.tab?.id === pending.tab) {
    if (msg.type === 'question') respond(pending.data);
    if (msg.type === 'answer') { pending.finish(msg.ok === true); respond(true); }
  }
});
