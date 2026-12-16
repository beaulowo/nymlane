import type { Address } from 'viem';
import type { createBrowserNymlane, TransferReview } from '../sdk.js';

let address: Address;
export async function callHost(method: string, arg?: unknown) {
  if (method === 'state') {
    if (!await chrome.runtime.sendMessage({ type: 'open-wallet' })) throw new Error('Unable to open wallet session.');
    for (let i = 0; i < 60; i++) {
      const state = await chrome.runtime.sendMessage({ type: 'host', method }).catch(() => null);
      if (state?.result) {
        address = state.result.address;
        return state.result;
      }
      await new Promise(resolve => setTimeout(resolve, 100));
    }
    throw new Error('Wallet session is unavailable.');
  }
  const reply = await chrome.runtime.sendMessage({ type: 'host', method, address, arg });
  if (!reply || reply.error) throw new Error(reply?.error ?? 'Wallet session ended. Reopen the wallet.');
  return reply.result;
}

type Client = ReturnType<typeof createBrowserNymlane>;
export async function remoteClient() {
  await callHost('connect');
  const sendTestnet: Client['sendTestnet'] = async ({ to, amountTbnb, confirm }) => {
    const id = crypto.randomUUID();
    function listener(msg: { type: string; id: string; review: TransferReview }, sender: chrome.runtime.MessageSender, respond: (ok: boolean) => void) {
      if (sender.url !== chrome.runtime.getURL('host.html') || msg.type !== 'review' || msg.id !== id) return;
      void confirm(msg.review).then(respond);
      return true;
    }
    chrome.runtime.onMessage.addListener(listener);
    try { return await callHost('send', { to, amount: amountTbnb, id }); }
    finally { chrome.runtime.onMessage.removeListener(listener); }
  };
  return {
    getTestnetBalance: () => callHost('balance'),
    getBalance: (target: Address) => callHost('mainnet', target),
    getQuote: (amount?: string) => callHost('quote', amount),
    testGuard: () => callHost('probe'),
    sendTestnet,
  };
}
