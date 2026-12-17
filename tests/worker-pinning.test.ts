import vm from 'node:vm';
import { describe, expect, it } from 'vitest';
import { ENTRY_GATEWAYS_JSON_PATH, workerShimSource } from '../src/browser/worker-shim.js';

const ORIGIN = 'https://validator.nymtech.net';
const GATEWAYS_JSON = ORIGIN + ENTRY_GATEWAYS_JSON_PATH;
const GATEWAYS_BINCODE = GATEWAYS_JSON + '&output=bincode';
const DESCRIBED = ORIGIN + '/api/v2/nym-nodes/described?page=0';

/** Shape of `/api/v2/unstable/nym-nodes/skimmed/entry-gateways` (checked against the live API). */
const DIRECTORY = {
  metadata: {},
  nodes: {
    pagination: { total: 3, page: 0, size: 3 },
    data: [
      { node_id: 1, ip_addresses: ['203.0.113.10', '2001:DB8::10'], entry: { hostname: 'GW1.Nym.Example', ws_port: 9000, wss_port: 9001 } },
      { node_id: 2, ip_addresses: ['[2001:db8:0:0::20]'], entry: { hostname: 'gw2.nym.example', ws_port: 9100, wss_port: null } },
      { node_id: 3, ip_addresses: ['198.51.100.30'], entry: { hostname: 'gw3.nym.example', ws_port: null, wss_port: null } },
    ],
  },
};

/** Shape of `/api/v2/nym-nodes/described`: every node type, so only entry gateways count. */
const DESCRIBED_BODY = {
  pagination: { total: 2, page: 0, size: 2 },
  data: [
    {
      node_id: 10,
      description: {
        declared_role: { mixnode: false, entry: true },
        host_information: { ip_address: ['192.0.2.40'], hostname: 'described-gw.nym.example' },
        mixnet_websockets: { ws_port: 9000, wss_port: 9001 },
      },
    },
    {
      node_id: 11,
      description: {
        declared_role: { mixnode: true, entry: false },
        host_information: { ip_address: ['192.0.2.41'], hostname: 'mixnode.nym.example' },
        mixnet_websockets: { ws_port: 9000, wss_port: 9001 },
      },
    },
  ],
};

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
const bincode = () => new Response('bincode', { status: 200, headers: { 'content-type': 'application/bincode' } });
const settle = async () => {
  for (let i = 0; i < 5; i += 1) await new Promise((r) => setImmediate(r));
};

type Posted = { api: string; url: string; host: string; allowed: boolean; pinnedHosts?: number };

function load(opts: { prefetch?: boolean; directory?: () => Promise<Response> } = {}) {
  const network: string[] = [];
  const posted: Posted[] = [];
  const sockets: string[] = [];
  const timers: Array<() => void> = [];
  const directory = opts.directory ?? (() => Promise.resolve(json(DIRECTORY)));
  const self: Record<string, unknown> = {
    location: { href: 'blob:https://nymlane.example/abc' },
    fetch: (input: string | Request, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input.url;
      const accept = new Headers(init?.headers ?? (typeof input === 'string' ? undefined : input.headers)).get('accept');
      network.push(`${url} ${accept}`);
      if (url === GATEWAYS_JSON && accept === 'application/json') return directory();
      if (url === DESCRIBED) return Promise.resolve(json(DESCRIBED_BODY));
      return Promise.resolve(bincode());
    },
    WebSocket: class {
      constructor(url: string) {
        sockets.push(url);
      }
    },
  };
  class BroadcastChannel {
    postMessage(msg: Posted) {
      posted.push(msg);
    }
  }
  const ctx = vm.createContext({
    self, BroadcastChannel, URL, Promise, Proxy, Reflect, TypeError, String, Date, Map, Headers, DOMException,
    setTimeout: (fn: () => void) => {
      timers.push(fn);
      return 0;
    },
  });
  // Worker sandboxes in other tests provide no Set; the shim must not need one.
  vm.runInContext('delete globalThis.Set; delete globalThis.WeakSet;', ctx);
  vm.runInContext(workerShimSource('test', { prefetch: opts.prefetch }), ctx);
  const fetch = self.fetch as (input: string, init?: RequestInit) => Promise<Response>;
  const Ws = self.WebSocket as new (url: string) => unknown;
  const gatewayList = () => fetch(GATEWAYS_BINCODE, { headers: { accept: 'application/bincode' } });
  const opens = (url: string) => {
    const before = sockets.length;
    try {
      new Ws(url);
    } catch (error) {
      expect(String(error)).toMatch(/not a registered Nym entry gateway/);
      return false;
    }
    return sockets.length === before + 1;
  };
  return { fetch, Ws, gatewayList, opens, network, posted, sockets, timers };
}

describe('worker gateway pinning', () => {
  it('pins hostnames, IPv4 and IPv6 addresses with their ws and wss ports from the directory', async () => {
    const w = load();
    await w.gatewayList();
    expect(w.posted.find((p) => p.api === 'worker.directory')).toMatchObject({
      url: ORIGIN, host: 'validator.nymtech.net', allowed: true, pinnedHosts: 7,
    });
    expect(w.opens('wss://gw1.nym.example:9001')).toBe(true);
    expect(w.opens('ws://gw1.nym.example:9000/')).toBe(true);
    expect(w.opens('wss://203.0.113.10:9001')).toBe(true);
    expect(w.opens('wss://[2001:db8::10]:9001')).toBe(true);
    expect(w.opens('wss://[2001:db8::20]:9100')).toBe(true);
    expect(w.opens('wss://[2001:db8::20]:9001')).toBe(false);
    // A node that declares neither port gets the standard 9000/9001.
    expect(w.opens('ws://gw3.nym.example:9000')).toBe(true);
    expect(w.opens('wss://198.51.100.30:9001')).toBe(true);
  });

  it('opens a registered gateway on :9001', async () => {
    const w = load();
    await w.gatewayList();
    expect(w.opens('wss://gw1.nym.example:9001/')).toBe(true);
    expect(w.sockets).toEqual(['wss://gw1.nym.example:9001/']);
    expect(w.posted.at(-1)).toMatchObject({ api: 'worker.WebSocket', host: 'gw1.nym.example', allowed: true });
  });

  it('refuses a look-alike gateway on the gateway port and reports it', async () => {
    const w = load();
    await w.gatewayList();
    expect(w.opens('wss://evil.example:9001')).toBe(false);
    expect(w.sockets).toHaveLength(0);
    expect(w.posted.at(-1)).toMatchObject({ api: 'worker.WebSocket', host: 'evil.example', allowed: false });
  });

  it('refuses a BNB RPC WebSocket and reports it', async () => {
    const w = load();
    await w.gatewayList();
    expect(w.opens('wss://bsc-rpc.publicnode.com')).toBe(false);
    expect(w.sockets).toHaveLength(0);
    expect(w.posted.at(-1)).toMatchObject({ api: 'worker.WebSocket', host: 'bsc-rpc.publicnode.com', allowed: false });
  });

  it('refuses a registered gateway on a port it does not serve, or over another scheme', async () => {
    const w = load();
    await w.gatewayList();
    expect(w.opens('wss://gw1.nym.example')).toBe(false);
    expect(w.opens('wss://gw1.nym.example:443/')).toBe(false);
    expect(w.opens('wss://gw1.nym.example:9002')).toBe(false);
    expect(w.opens('https://gw1.nym.example:9001')).toBe(false);
    expect(w.opens('not a url')).toBe(false);
    expect(w.sockets).toHaveLength(0);
  });

  it.each([
    ['an empty directory', () => Promise.resolve(json({ nodes: { data: [] } }))],
    ['an HTTP error', () => Promise.resolve(json({ message: 'Bad gateway' }, 502))],
    ['a body that is not JSON', () => Promise.resolve(new Response('<html>', { status: 200 }))],
    ['a network failure', () => Promise.reject(new TypeError('Failed to fetch'))],
  ])('fails closed on %s', async (_label, directory) => {
    const w = load({ directory });
    const res = await w.gatewayList();
    expect(await res.text()).toBe('bincode');
    expect(w.posted.find((p) => p.api === 'worker.directory')).toMatchObject({ pinnedHosts: 0 });
    expect(w.opens('wss://gw1.nym.example:9001')).toBe(false);
  });

  it('fails closed when the directory never answers', async () => {
    const w = load({ directory: () => new Promise<Response>(() => {}) });
    let served = false;
    const pending = w.gatewayList().then((r) => (served = true, r));
    await settle();
    expect(served).toBe(false);
    for (const fire of w.timers) fire();
    await pending;
    expect(w.opens('wss://gw1.nym.example:9001')).toBe(false);
  });

  it('holds the client gateway list until the allowlist is ready', async () => {
    let release!: (res: Response) => void;
    const w = load({ directory: () => new Promise<Response>((r) => (release = r)) });
    expect(w.network).toHaveLength(0);
    let served = false;
    const first = w.gatewayList().then((r) => (served = true, r));
    const second = w.gatewayList();
    await settle();
    expect(served).toBe(false);
    expect(w.network.filter((r) => r === GATEWAYS_JSON + ' application/json')).toHaveLength(1);
    release(json(DIRECTORY));
    expect(await (await first).text()).toBe('bincode');
    await second;
    expect(w.opens('wss://gw1.nym.example:9001')).toBe(true);
  });

  it('prefetches the directory with the setup reads and gates the early gateway list on it', async () => {
    let release!: (res: Response) => void;
    const w = load({ prefetch: true, directory: () => new Promise<Response>((r) => (release = r)) });
    expect(w.network).toContain(GATEWAYS_JSON + ' application/json');
    const before = w.network.length;
    let served = false;
    const pending = w.gatewayList().then((r) => (served = true, r));
    await settle();
    expect(served).toBe(false);
    release(json(DIRECTORY));
    expect(await (await pending).text()).toBe('bincode');
    expect(w.network).toHaveLength(before);
    expect(w.posted.find((p) => p.api === 'worker.directory')).toMatchObject({ host: 'validator.nymtech.net', pinnedHosts: 7 });
    expect(w.opens('wss://gw1.nym.example:9001')).toBe(true);
  });

  it('also pins entry gateways from a described-nodes response the client reads', async () => {
    const w = load();
    const res = await w.fetch(DESCRIBED, { headers: { accept: 'application/json' } });
    expect(await res.json()).toEqual(DESCRIBED_BODY);
    await settle();
    expect(w.opens('wss://described-gw.nym.example:9001')).toBe(true);
    expect(w.opens('wss://192.0.2.40:9001')).toBe(true);
    expect(w.opens('wss://mixnode.nym.example:9001')).toBe(false);
  });

  it('trusts hosts seeded by the page before the directory loads', () => {
    const fetched: string[] = [];
    const sockets: string[] = [];
    const self = {
      location: { href: 'blob:x' },
      fetch: (u: string) => (fetched.push(u), Promise.resolve()),
      WebSocket: class {
        constructor(url: string) {
          sockets.push(url);
        }
      },
    };
    vm.runInNewContext(workerShimSource('test', { pinnedHosts: { 'seeded.nym.example': [9001] } }), {
      self, BroadcastChannel: class { postMessage() {} }, URL, Promise, Proxy, Reflect, TypeError, String, Date, Map,
    });
    new self.WebSocket('wss://seeded.nym.example:9001');
    expect(sockets).toEqual(['wss://seeded.nym.example:9001']);
    expect(fetched).toHaveLength(0);
  });
});
