// An isolated content script forwards only RPC requests. The extension gets the
// caller's origin and document identity from Chrome, never from the page payload.
const allowed = new Set(['eth_requestAccounts', 'eth_accounts', 'eth_chainId', 'net_version',
  'eth_getBalance', 'personal_sign', 'eth_sendTransaction', 'wallet_revokePermissions']);

async function request(method: string, params: unknown[]) {
  if (!allowed.has(method)) return { error: { code: 4200, message: 'Unsupported method' } };
  if (method === 'eth_chainId') return { result: '0x61' };
  if (method === 'net_version') return { result: '97' };
  if (method === 'eth_requestAccounts') {
    await chrome.runtime.sendMessage({ type: 'open-wallet' });
    for (let i = 0; i < 60; i++) {
      if (await chrome.runtime.sendMessage({ type: 'wallet-ready' }).catch(() => false)) break;
      await new Promise(resolve => setTimeout(resolve, 150));
    }
  }
  // Never replay a signature or transfer after the response channel closes.
  const response = await chrome.runtime.sendMessage({ type: 'wallet-rpc', method, params }).catch(() => null);
  if (response) return response;
  if (method === 'eth_accounts') return { result: [] };
  return { error: { code: 4900, message: 'Wallet unavailable. Check the wallet before retrying.' } };
}

window.addEventListener('message', async ({ source, origin, data }) => {
  if (source !== window || origin !== location.origin || data?.type !== 'nymlane:request' ||
      typeof data.id !== 'string' || !Array.isArray(data.params)) return;
  let response;
  try { response = await request(data.method, data.params); }
  catch { response = { error: { code: 4900, message: 'Reload the page to connect.' } }; }
  window.postMessage({ type: 'nymlane:response', id: data.id, ...response }, location.origin);
});
chrome.runtime.onMessage.addListener(message => {
  if (message?.type === 'wallet-revoked') window.postMessage({ type: 'nymlane:revoked' }, location.origin);
});
chrome.runtime.onMessage.addListener((message, _sender, respond) => {
  if (message?.type === 'wallet-check') respond(true);
});
