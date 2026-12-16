import { NYM_API_ORIGINS } from './policy.js';

export interface WorkerEgressRecord {
  api: string;
  url: string;
  host: string;
  allowed: boolean;
  at: string;
}

/**
 * Nym API reads a fresh smolmix client makes during setup, with the Accept header it
 * sends (observed in mix-tunnel 0.3.7). Without them the client waits on them one phase at
 * a time: entry gateways, then topology after registration, then IPR discovery. A path the
 * client no longer requests is simply never served and expires.
 */
const NYM_API_PREFETCH: Array<[string, string]> = [
  ['/api/v2/unstable/nym-nodes/skimmed/entry-gateways?page=0&output=bincode', 'application/bincode'],
  ['/api/v1/epoch/key-rotation-info', 'application/bincode'],
  ['/api/v1/nym-nodes/rewarded-set', 'application/bincode'],
  ['/api/v2/unstable/nym-nodes/skimmed/mixnodes/active?page=0', 'application/bincode'],
  ['/api/v2/unstable/nym-nodes/skimmed/entry-gateways?page=0', 'application/bincode'],
  ['/api/v2/nym-nodes/described?page=0', 'application/json'],
  ['/api/v2/unstable/nym-nodes/skimmed?page=0&output=bincode', 'application/json'],
];

/**
 * Source prepended to the mixnet worker. It runs before smolmix-wasm loads, records every
 * connection the worker opens and refuses HTTP(S) to anything but the Nym API. The page
 * CSP already enforces the same rule; this layer exists so the page can show the worker's
 * real destinations, which the page's own Resource Timing cannot see.
 */
export function workerShimSource(channel: string, opts: { prefetch?: boolean } = {}): string {
  const config = JSON.stringify({ channel, httpOrigins: NYM_API_ORIGINS, prefetch: opts.prefetch ? NYM_API_PREFETCH : [] });
  return `;(() => {
  const cfg = ${config};
  const ch = new BroadcastChannel(cfg.channel);
  const send = (api, raw, allowed) => {
    let host = '';
    let url = String(raw);
    try { const u = new URL(url, self.location.href); host = u.hostname; url = u.protocol === 'blob:' ? 'blob:' : u.origin; } catch {}
    try { ch.postMessage({ api, url, host, allowed, at: new Date().toISOString() }); } catch {}
  };
  const httpAllowed = (raw) => {
    try {
      const u = new URL(String(raw), self.location.href);
      if (u.protocol === 'blob:' || u.protocol === 'data:') return true;
      return cfg.httpOrigins.includes(u.origin);
    } catch { return false; }
  };
  const nativeFetch = self.fetch;
  // One-shot copies of the Nym API reads every fresh client makes, started while the WASM
  // is still being decoded. Kept in memory only, served once, then dropped.
  const early = new Map();
  for (const [path, accept] of cfg.prefetch) {
    const url = cfg.httpOrigins[0] + path;
    send('worker.fetch', url, true);
    early.set(url + ' ' + accept, nativeFetch.call(self, url, { headers: { accept }, credentials: 'omit', cache: 'no-store' })
      .then((r) => (r.ok ? r : null), () => null));
  }
  if (early.size) setTimeout(() => early.clear(), 120000);
  const takeEarly = (input, init, raw) => {
    if (!early.size) return null;
    const req = typeof input === 'object' && input && 'url' in input ? input : null;
    if (String((init && init.method) || (req && req.method) || 'GET').toUpperCase() !== 'GET') return null;
    let accept = '';
    try { accept = new Headers((init && init.headers) || (req && req.headers) || undefined).get('accept') || ''; } catch { return null; }
    const key = new URL(String(raw), self.location.href).href + ' ' + accept;
    const hit = early.get(key);
    if (!hit) return null;
    early.delete(key);
    const signal = (init && init.signal) || (req && req.signal);
    const fallback = () => nativeFetch.call(self, input, init);
    const served = hit.then((r) => r || (send('worker.fetch', raw, true), fallback()));
    if (!signal) return served;
    return Promise.race([served, new Promise((_, reject) => {
      const abort = () => reject(signal.reason || new DOMException('Aborted', 'AbortError'));
      if (signal.aborted) abort(); else signal.addEventListener('abort', abort, { once: true });
    })]);
  };
  self.fetch = function (input, init) {
    const raw = typeof input === 'string' || input instanceof URL ? String(input) : input && input.url;
    const ok = httpAllowed(raw);
    if (ok) {
      const hit = takeEarly(input, init, raw);
      if (hit) return hit;
    }
    send('worker.fetch', raw, ok);
    if (!ok) return Promise.reject(new TypeError('Nymlane: direct HTTP from the mixnet worker is blocked'));
    return nativeFetch.call(self, input, init);
  };
  const NativeXhr = self.XMLHttpRequest;
  if (NativeXhr) {
    const open = NativeXhr.prototype.open;
    NativeXhr.prototype.open = function (method, raw) {
      const ok = httpAllowed(raw);
      send('worker.XMLHttpRequest', raw, ok);
      if (!ok) throw new TypeError('Nymlane: direct HTTP from the mixnet worker is blocked');
      return open.apply(this, arguments);
    };
  }
  const NativeWs = self.WebSocket;
  if (NativeWs) {
    // Gateways are Nym nodes on arbitrary hosts, so WebSockets are recorded, not filtered.
    self.WebSocket = new Proxy(NativeWs, {
      construct(target, args) {
        send('worker.WebSocket', args[0], true);
        return Reflect.construct(target, args);
      },
    });
  }
  if (self.EventSource) {
    self.EventSource = function (raw) {
      send('worker.EventSource', raw, false);
      throw new TypeError('Nymlane: EventSource is blocked in the mixnet worker');
    };
  }
  if (self.importScripts) {
    const nativeImport = self.importScripts;
    self.importScripts = function (...urls) {
      for (const raw of urls) {
        const ok = httpAllowed(raw);
        send('worker.importScripts', raw, ok);
        if (!ok) throw new TypeError('Nymlane: importScripts is blocked in the mixnet worker');
      }
      return nativeImport.apply(self, urls);
    };
  }
})();
`;
}
