import vm from 'node:vm';
import { describe, expect, it } from 'vitest';
import { workerShimSource } from '../src/browser/worker-shim.js';

const API = 'https://validator.nymtech.net/api';

function load(status = 200) {
  const network: Array<{ url: string; accept: string | null }> = [];
  const posted: Array<{ api: string; url: string }> = [];
  const self: Record<string, unknown> = {
    location: { href: 'blob:https://nymlane.example/abc' },
    fetch: (input: string | Request, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input.url;
      const accept = new Headers(init?.headers ?? (typeof input === 'string' ? undefined : input.headers)).get('accept');
      network.push({ url, accept });
      return Promise.resolve(new Response(`body ${network.length}`, { status }));
    },
  };
  class BroadcastChannel {
    postMessage(msg: { api: string; url: string }) {
      posted.push(msg);
    }
  }
  vm.runInNewContext(workerShimSource('test', { prefetch: true }), {
    self, BroadcastChannel, URL, Promise, Proxy, Reflect, TypeError, String, Date, Map, Headers, DOMException, setTimeout,
  });
  const fetch = self.fetch as (input: string | Request, init?: RequestInit) => Promise<Response>;
  return { fetch, network, posted };
}

describe('worker prefetch', () => {
  it('starts the setup reads at once, only to the Nym API', () => {
    const w = load();
    expect(w.network.length).toBeGreaterThan(3);
    expect(w.network.every((r) => r.url.startsWith(API + '/'))).toBe(true);
    expect(w.posted.every((p) => p.api === 'worker.fetch')).toBe(true);
  });

  it('serves a prefetched read once, then goes to the network', async () => {
    const w = load();
    const before = w.network.length;
    const req = new Request(API + '/v1/nym-nodes/rewarded-set', { headers: { accept: 'application/bincode', 'content-type': 'application/bincode' } });
    expect((await w.fetch(req)).status).toBe(200);
    expect(w.network.length).toBe(before);
    await w.fetch(new Request(API + '/v1/nym-nodes/rewarded-set', { headers: { accept: 'application/bincode' } }));
    expect(w.network.length).toBe(before + 1);
  });

  it('does not serve a read with a different Accept header or method', async () => {
    const w = load();
    const before = w.network.length;
    await w.fetch(API + '/v1/nym-nodes/rewarded-set', { headers: { accept: 'application/json' } });
    await w.fetch(API + '/v1/nym-nodes/rewarded-set', { method: 'POST', headers: { accept: 'application/bincode' } });
    expect(w.network.length).toBe(before + 2);
  });

  it('refetches an unsuccessful early response from the same Nym endpoint', async () => {
    const w = load(503);
    const before = w.network.length;
    const url = API + '/v1/nym-nodes/rewarded-set';
    await w.fetch(url, { headers: { accept: 'application/bincode' } });
    expect(w.network.length).toBe(before + 1);
    expect(w.network.at(-1)?.url).toBe(url);
  });

  it('still refuses hosts outside the Nym API', async () => {
    const w = load();
    await expect(w.fetch('https://bsc-dataseed.bnbchain.org/')).rejects.toThrow(/blocked/);
  });

  it('is off unless asked for', () => {
    const fetched: string[] = [];
    const self = { location: { href: 'blob:x' }, fetch: (u: string) => { fetched.push(u); return Promise.resolve(); } };
    vm.runInNewContext(workerShimSource('test'), { self, BroadcastChannel: class { postMessage() {} }, URL, Promise, Proxy, Reflect, TypeError, String, Date, Map });
    expect(fetched).toHaveLength(0);
  });
});
