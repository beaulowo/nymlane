import { formatEther, stringToHex, verifyMessage, type Address, type Hex } from 'viem';

interface Provider {
  request(args: { method: string; params?: unknown[] }): Promise<unknown>;
  on(event: string, handler: (accounts: Address[]) => void): void;
}

const el = (id: string) => document.getElementById(id)!;
const connect = el('send') as HTMLButtonElement;
const challenge = 'Nymlane wallet check\n' + location.origin + '\nNonce ' + crypto.randomUUID();
el('challenge').textContent = challenge;
let wallet: Provider | undefined;
let address: Address | undefined;

function display(account?: Address) {
  address = account;
  el('funds').textContent = account ? 'Connected' : 'Not connected';
  el('owner').textContent = account || 'Connect to share a test account with this page.';
  connect.textContent = account ? 'Disconnect' : 'Connect Nymlane';
  el('read').hidden = el('sign').hidden = !account;
  el('verified').textContent = '';
}

window.addEventListener('eip6963:announceProvider', event => {
  const { info, provider } = (event as CustomEvent).detail;
  if (info.rdns !== 'tech.0x39.nymlane' || wallet) return;
  wallet = provider as Provider;
  wallet.on('accountsChanged', accounts => {
    if (!accounts.length) {
      display();
      el('feedback').textContent = 'Disconnected.';
    }
  });
});
window.dispatchEvent(new Event('eip6963:requestProvider'));
el('feedback').textContent = wallet ? 'Nymlane extension detected.' : 'Load the Nymlane extension in Chrome, then reload this page.';

async function request(method: string, params: unknown[] = []) {
  if (!wallet) throw new Error('Extension unavailable. Load it in Chrome and reload this page.');
  return wallet.request({ method, params });
}
for (const button of document.querySelectorAll('button')) button.onclick = async () => {
  const buttons = document.querySelectorAll('button');
  buttons.forEach(b => { b.disabled = true; });
  el('feedback').textContent = 'Waiting for Nymlane…';
  try {
    if (button === connect) {
      if (address) {
        await request('wallet_revokePermissions', [{ eth_accounts: {} }]);
        display();
        el('feedback').textContent = 'Disconnected.';
      } else {
        const [account] = await request('eth_requestAccounts') as Address[];
        if (!account || await request('eth_chainId') !== '0x61') throw new Error('Expected BSC Testnet.');
        display(account);
        el('feedback').textContent = 'Test account connected.';
      }
    } else if (address && button.id === 'read') {
      const raw = await request('eth_getBalance', [address, 'latest']) as Hex;
      el('funds').textContent = formatEther(BigInt(raw)) + ' tBNB';
      el('feedback').textContent = 'Received testnet balance from the extension.';
    } else if (address) {
      const signature = await request('personal_sign', [stringToHex(challenge), address]) as Hex;
      if (!await verifyMessage({ address, message: challenge, signature })) throw new Error('Signature mismatch.');
      el('verified').textContent = 'Signature verified for this account.';
      el('feedback').textContent = 'Verified locally. No transaction sent.';
    }
  } catch (error) {
    el('feedback').textContent = (error as Error).message;
  } finally {
    buttons.forEach(b => { b.disabled = false; });
  }
};
