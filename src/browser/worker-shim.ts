import { NYM_API_ORIGINS } from './policy.js';

export interface WorkerEgressRecord {
  api: string;
  url: string;
  host: string;
  allowed: boolean;
  at: string;
  /** Set on `worker.directory` records: how many gateway hosts the worker pinned. */
  pinnedHosts?: number;
}

export interface WorkerShimOptions {
  prefetch?: boolean;
  /** Refuse WebSockets to anything but a registered Nym entry gateway. Default true. */
  pinGateways?: boolean;
  /** Gateway hosts (lowercase, IPv6 without brackets) to allow before the directory loads. */
  pinnedHosts?: Record<string, number[]>;
}

/** Registered entry gateways as JSON, the source of the worker's WebSocket allowlist. */
export const ENTRY_GATEWAYS_JSON_PATH = '/api/v2/unstable/nym-nodes/skimmed/entry-gateways?page=0';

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
 * connection the worker opens, refuses HTTP(S) to anything but the Nym API and, with
 * pinGateways, refuses WebSockets to anything but a registered Nym entry gateway. The page
 * CSP has to allow `wss:` to any host because gateways are ordinary Nym nodes, so this
 * allowlist is the only layer that keeps the worker's socket on the Nym network.
 *
 * The generated code avoids Set and other globals that minimal VM sandboxes in the tests
 * do not provide; host lookups use a prototype-less object.
 */
export function workerShimSource(channel: string, opts: WorkerShimOptions = {}): string {
  const pinGateways = opts.pinGateways ?? true;
  const prefetch = opts.prefetch ? [...NYM_API_PREFETCH] : [];
  if (opts.prefetch && pinGateways) prefetch.push([ENTRY_GATEWAYS_JSON_PATH, 'application/json']);
  const config = JSON.stringify({
    channel,
    httpOrigins: NYM_API_ORIGINS,
    prefetch,
    pinGateways,
    pinnedHosts: opts.pinnedHosts ?? {},
    gatewaysPath: ENTRY_GATEWAYS_JSON_PATH,
  });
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

  // Gateway allowlist: host -> ports. Empty until the Nym directory loads, so a failed or
  // garbled directory leaves every WebSocket refused.
  const pinned = Object.create(null);
  const bareHost = (h) => String(h).replace(/^\\[|\\]$/g, '').toLowerCase();
  const pin = (raw, ports) => {
    if (typeof raw !== 'string' || !raw) return;
    let host = bareHost(raw);
    // Canonical form as a WebSocket URL would report it (compressed IPv6, punycode).
    try { host = bareHost(new URL('wss://' + (host.indexOf(':') >= 0 ? '[' + host + ']' : host)).hostname); } catch { return; }
    const list = pinned[host] || (pinned[host] = []);
    for (const p of ports) if (list.indexOf(p) < 0) list.push(p);
  };
  const validPort = (p) => typeof p === 'number' && p > 0 && p < 65536 && p === Math.floor(p);
  const portsOf = (ws) => {
    const out = [];
    if (ws && validPort(ws.ws_port)) out.push(ws.ws_port);
    if (ws && validPort(ws.wss_port)) out.push(ws.wss_port);
    return out.length ? out : [9000, 9001];
  };
  const learn = (json) => {
    const nodes = json && json.nodes && Array.isArray(json.nodes.data) ? json.nodes.data
      : json && Array.isArray(json.data) ? json.data : [];
    for (const node of nodes) {
      if (!node || typeof node !== 'object') continue;
      const d = node.description;
      if (d && typeof d === 'object') {
        // /nym-nodes/described lists every node; only declared entry gateways are pinned.
        if (!d.declared_role || d.declared_role.entry !== true) continue;
        const info = d.host_information || {};
        const ports = portsOf(d.mixnet_websockets);
        const ips = info.ip_address || info.ip_addresses;
        if (Array.isArray(ips)) for (const ip of ips) pin(ip, ports);
        pin(info.hostname, ports);
      } else {
        const ports = portsOf(node.entry);
        if (Array.isArray(node.ip_addresses)) for (const ip of node.ip_addresses) pin(ip, ports);
        if (node.entry) pin(node.entry.hostname, ports);
      }
    }
  };
  // Parse failures (a non-JSON body, a test stub) leave the allowlist as it was.
  const learnFrom = (res, copy) => {
    try { return Promise.resolve((copy ? res.clone() : res).json()).then(learn).catch(() => {}); } catch { return Promise.resolve(); }
  };
  for (const host in cfg.pinnedHosts) pin(host, cfg.pinnedHosts[host]);

  const announce = () => {
    try {
      ch.postMessage({ api: 'worker.directory', url: cfg.httpOrigins[0], host: new URL(cfg.httpOrigins[0]).hostname, allowed: true, pinnedHosts: Object.keys(pinned).length, at: new Date().toISOString() });
    } catch {}
  };
  const directory = (load) => load.then(announce, announce);
  // A hung directory request must not hold the client forever; the allowlist then stays
  // as it is (empty unless seeded) and the gateway socket is refused.
  const bounded = (p) => (typeof setTimeout === 'function' ? Promise.race([p, new Promise((r) => setTimeout(r, 30000))]) : p);
  let allowlistReady = null;
  const gatewaysUrl = cfg.httpOrigins[0] + cfg.gatewaysPath;
  const loadAllowlist = () => {
    if (allowlistReady) return allowlistReady;
    send('worker.fetch', gatewaysUrl, true);
    allowlistReady = directory(nativeFetch.call(self, gatewaysUrl, { headers: { accept: 'application/json' }, credentials: 'omit', cache: 'no-store' })
      .then((r) => (r && r.ok ? learnFrom(r, false) : null), () => null));
    return allowlistReady;
  };
  const isGatewayList = (raw) => {
    try { const u = new URL(String(raw), self.location.href); return cfg.httpOrigins.includes(u.origin) && /\\/entry-gateways$/.test(u.pathname); } catch { return false; }
  };
  const isDescribed = (raw) => {
    try { const u = new URL(String(raw), self.location.href); return cfg.httpOrigins.includes(u.origin) && /\\/nym-nodes\\/described$/.test(u.pathname); } catch { return false; }
  };
  const sniff = (res) => {
    if (res && res.ok) learnFrom(res, true);
    return res;
  };

  // One-shot copies of the Nym API reads every fresh client makes, started while the WASM
  // is still being decoded. Kept in memory only, served once, then dropped.
  const early = new Map();
  for (const [path, accept] of cfg.prefetch) {
    const url = cfg.httpOrigins[0] + path;
    const gateways = cfg.pinGateways && path === cfg.gatewaysPath && accept === 'application/json';
    send('worker.fetch', url, true);
    let learned = null;
    const res = nativeFetch.call(self, url, { headers: { accept }, credentials: 'omit', cache: 'no-store' })
      .then((r) => {
        if (!r.ok) return null;
        if (gateways) learned = learnFrom(r, true);
        return r;
      }, () => null);
    early.set(url + ' ' + accept, res);
    if (gateways) allowlistReady = directory(res.then(() => learned));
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
    let res = ok ? takeEarly(input, init, raw) : null;
    if (!res) {
      send('worker.fetch', raw, ok);
      if (!ok) return Promise.reject(new TypeError('Nymlane: direct HTTP from the mixnet worker is blocked'));
      res = nativeFetch.call(self, input, init);
    }
    if (cfg.pinGateways && isDescribed(raw)) return res.then(sniff);
    // The client picks its gateway from this list, so it gets the list only once the
    // allowlist is ready; its gateway socket can then never race an empty allowlist.
    if (cfg.pinGateways && isGatewayList(raw)) {
      const ready = bounded(loadAllowlist());
      return res.then((r) => ready.then(() => r));
    }
    return res;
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
  const gatewayAllowed = (raw) => {
    try {
      const u = new URL(String(raw));
      if (u.protocol !== 'wss:' && u.protocol !== 'ws:') return false;
      const ports = pinned[bareHost(u.hostname)];
      return !!ports && ports.indexOf(Number(u.port || (u.protocol === 'wss:' ? 443 : 80))) >= 0;
    } catch { return false; }
  };
  const NativeWs = self.WebSocket;
  if (NativeWs) {
    self.WebSocket = new Proxy(NativeWs, {
      construct(target, args) {
        if (cfg.pinGateways && !gatewayAllowed(args[0])) {
          send('worker.WebSocket', args[0], false);
          throw new TypeError('Nymlane: WebSocket target is not a registered Nym entry gateway');
        }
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
