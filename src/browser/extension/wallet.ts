import type { Address, Hex } from 'viem';
import { signingText, transferRequest } from './requests.js';

interface Wallet {
  account(): Address;
  available(): boolean;
  approve(title: string, origin: string, detail: string, button: string): Promise<boolean>;
  sign(message: string, origin: string): Promise<Hex>;
  getBalance(): Promise<Hex>;
  send(to: Address, amount: string, origin: string, active: () => Promise<boolean>): Promise<Hex>;
}

export function enableProvider(wallet: Wallet) {
  const sites = new Map<string, { tab: number; origin: string }>();
  const notify = (tab: number, documentId: string, type: string) =>
    chrome.runtime.sendMessage({ type: 'notify-site', tab, documentId, event: type }).catch(() => false);
  const changed = () => void chrome.runtime.sendMessage({ type: 'sites-changed', connected: sites.size > 0 }).catch(() => {});
  let pending = false;

  function revoke() {
    for (const [documentId, { tab }] of sites) {
      void notify(tab, documentId, 'wallet-revoked');
    }
    sites.clear();
    changed();
  }

  window.addEventListener('pagehide', revoke);

  chrome.runtime.onMessage.addListener((request, sender, respond) => {
    const { origin, tab, documentId } = sender;
    if (!tab?.id || !documentId || sender.id !== chrome.runtime.id || sender.frameId !== 0 ||
        !origin || !sender.url || new URL(sender.url).origin !== origin ||
        !/^https:\/\/|^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(origin)) return;
    if (request?.type === 'wallet-ready') { respond(true); return; }
    if (request?.type !== 'wallet-rpc') return;
    const tabId = tab.id;
    const { method, params } = request;
    const address = wallet.account();
    const authorized = sites.get(documentId)?.origin === origin;
    const failure = (code: number, message: string) => respond({ error: { code, message } });
    const result = (value: unknown) => respond({ result: value });
    if (method === 'eth_accounts') { result(authorized ? [address] : []); return; }
    if (method !== 'eth_requestAccounts' && !authorized) { failure(4100, 'Connect this site first.'); return; }
    if (pending || !wallet.available()) { failure(-32002, 'Finish the open wallet request first.'); return; }
    if (method === 'wallet_revokePermissions') {
      sites.delete(documentId);
      void notify(tabId, documentId, 'wallet-revoked');
      changed();
      result(null);
      return;
    }
    const active = async () => wallet.account() === address &&
      await notify(tabId, documentId, 'wallet-check') === true;
    pending = true;
    const handle = async () => {
      if (method === 'eth_requestAccounts') {
        if (!authorized) {
          const ok = await wallet.approve('Connect to site?', origin,
            'Share your testnet address with this page. Each signature or transfer requires a separate approval.', 'Connect');
          if (!ok || !await active()) return failure(4001, 'Connection cancelled.');
          sites.set(documentId, { tab: tabId, origin });
          changed();
        }
        return result([address]);
      }
      if (method === 'eth_getBalance') {
        if (typeof params[0] !== 'string' || params[0].toLowerCase() !== address.toLowerCase() ||
            (params[1] !== undefined && params[1] !== 'latest')) return failure(-32602, 'Expected the connected account at latest.');
        return result(await wallet.getBalance());
      }
      if (method === 'personal_sign') {
        const message = signingText(params, address);
        const ok = await wallet.approve('Sign this message?', origin, message, 'Sign message');
        if (!ok || !sites.has(documentId) || !await active()) return failure(4001, 'Signature cancelled.');
        return result(await wallet.sign(message, origin));
      }
      if (method === 'eth_sendTransaction') {
        const { to, amountTbnb } = transferRequest(params, address);
        return result(await wallet.send(to, amountTbnb, origin, async () => sites.has(documentId) && await active()));
      }
      failure(4200, 'Unsupported request.');
    };
    void handle().catch((error: Error) => {
      const code = /cancelled/.test(error.message) ? 4001 : error instanceof TypeError ? -32602 : -32603;
      failure(code, error.message);
    })
      .finally(() => { pending = false; });
    return true;
  });
  return { revoke, connected: () => sites.size > 0, busy: () => pending };
}
