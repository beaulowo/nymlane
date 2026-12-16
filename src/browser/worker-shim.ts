import { NYM_API_ORIGINS } from './policy.js';

export interface WorkerEgressRecord {
  api: string;
  url: string;
  host: string;
  allowed: boolean;
  at: string;
}

/**
 * Source prepended to the mixnet worker. It runs before smolmix-wasm loads, records every
 * connection the worker opens and refuses HTTP(S) to anything but the Nym API. The page
 * CSP already enforces the same rule; this layer exists so the page can show the worker's
 * real destinations, which the page's own Resource Timing cannot see.
 */
export function workerShimSource(channel: string): string {
  const config = JSON.stringify({ channel, httpOrigins: NYM_API_ORIGINS });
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
  self.fetch = function (input, init) {
    const raw = typeof input === 'string' || input instanceof URL ? String(input) : input && input.url;
    const ok = httpAllowed(raw);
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
