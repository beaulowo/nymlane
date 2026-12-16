type Listener = (data: unknown) => void;
const listeners = new Map<string, Set<Listener>>();
const pending = new Map<string, (response: { error?: { code: number; message: string }; result: unknown }) => void>();
function emit(name: string, value: unknown) {
  listeners.get(name)?.forEach(listener => listener(value));
}

window.addEventListener('message', ({ origin, source, data }) => {
  if (source !== window || origin !== location.origin) return;
  if (data?.type === 'nymlane:revoked') emit('accountsChanged', []);
  if (data?.type !== 'nymlane:response') return;
  const resolve = pending.get(data.id);
  pending.delete(data.id);
  resolve?.(data);
});

const provider = Object.freeze({
  isNymlane: true,
  chainId: '0x61',
  request({ method, params = [] }: { method: string; params?: unknown[] }) {
    if (!Array.isArray(params)) return Promise.reject(Object.assign(new Error('Expected array parameters'), { code: -32602 }));
    return new Promise((resolve, reject) => {
      const id = crypto.randomUUID();
      pending.set(id, ({ error, result }) => {
        if (error) return reject(Object.assign(new Error(error.message), { code: error.code }));
        resolve(result);
        if (method === 'eth_requestAccounts') {
          emit('connect', { chainId: '0x61' });
          emit('accountsChanged', result);
        }
      });
      window.postMessage({ type: 'nymlane:request', id, method, params }, location.origin);
    });
  },
  on(event: string, listener: Listener) {
    if (!listeners.has(event)) listeners.set(event, new Set());
    listeners.get(event)!.add(listener);
    return this;
  },
  removeListener(event: string, listener: Listener) {
    listeners.get(event)?.delete(listener);
    return this;
  },
});

declare const NYMLANE_ICON: string;
const info = Object.freeze({ uuid: crypto.randomUUID(), name: 'Nymlane', rdns: 'tech.0x39.nymlane', icon: NYMLANE_ICON });
const announce = () => window.dispatchEvent(new CustomEvent('eip6963:announceProvider', { detail: Object.freeze({ info, provider }) }));
window.addEventListener('eip6963:requestProvider', announce);
if (!('ethereum' in window)) Object.assign(window, { ethereum: provider });
announce();
