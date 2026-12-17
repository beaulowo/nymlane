import vm from 'node:vm';
import { describe, expect, it } from 'vitest';
import { BSC_MAINNET, BSC_TESTNET, DEFILLAMA_BNB_PRICE_URL, OPBNB_MAINNET } from '../src/bnb/chains.js';
import { dashboardCsp, PAGE_LOCKDOWN_CSP } from '../src/browser/policy.js';
import { workerShimSource } from '../src/browser/worker-shim.js';

function directive(policy: string, name: string): string[] {
  const part = policy.split(';').map((p) => p.trim()).find((p) => p.startsWith(`${name} `));
  return part ? part.split(/\s+/).slice(1) : [];
}

describe('dashboard CSP', () => {
  it('never lets the page or the mixnet worker reach a BNB RPC or price host over HTTPS', () => {
    const connect = directive(dashboardCsp(), 'connect-src');
    for (const rpc of [BSC_MAINNET.rpcUrl, BSC_TESTNET.rpcUrl, OPBNB_MAINNET.rpcUrl, DEFILLAMA_BNB_PRICE_URL]) {
      const origin = new URL(rpc).origin;
      expect(connect).not.toContain(origin);
    }
    expect(connect).not.toContain('https:');
    expect(connect).not.toContain('*');
  });

  it('allows the WASM client but no inline or remote script', () => {
    expect(directive(dashboardCsp(), 'script-src')).toEqual(["'self'", "'wasm-unsafe-eval'"]);
    expect(dashboardCsp()).toContain("default-src 'none'");
  });

  it('narrows the page to same-origin connections after setup', () => {
    expect(PAGE_LOCKDOWN_CSP).toBe("connect-src 'self'");
  });
});

describe('worker shim', () => {
  function load(opts?: Parameters<typeof workerShimSource>[1]) {
    const posted: Array<{ api: string; host: string; allowed: boolean }> = [];
    const fetched: string[] = [];
    const sockets: string[] = [];
    const self: Record<string, unknown> = {
      location: { href: 'blob:https://nymlane.example/abc' },
      fetch: (url: string) => {
        fetched.push(String(url));
        return Promise.resolve('ok');
      },
      WebSocket: class {
        constructor(url: string) {
          sockets.push(url);
        }
      },
    };
    class BroadcastChannel {
      postMessage(msg: { api: string; host: string; allowed: boolean }) {
        posted.push(msg);
      }
    }
    vm.runInNewContext(workerShimSource('test', opts), { self, BroadcastChannel, URL, Promise, Proxy, Reflect, TypeError, String, Date });
    return { self, posted, fetched, sockets };
  }

  it('lets the worker reach the Nym API', async () => {
    const w = load();
    await (w.self.fetch as (u: string) => Promise<unknown>)('https://validator.nymtech.net/api/v1/nym-nodes');
    expect(w.fetched).toHaveLength(1);
    expect(w.posted[0]).toMatchObject({ api: 'worker.fetch', host: 'validator.nymtech.net', allowed: true });
  });

  it('refuses direct HTTPS from the worker to a BNB RPC host', async () => {
    const w = load();
    await expect((w.self.fetch as (u: string) => Promise<unknown>)(BSC_MAINNET.rpcUrl)).rejects.toThrow(/blocked/);
    expect(w.fetched).toHaveLength(0);
    expect(w.posted[0]).toMatchObject({ host: 'bsc-dataseed.bnbchain.org', allowed: false });
  });

  it('opens WebSockets only to a pinned Nym entry gateway', () => {
    const w = load({ pinnedHosts: { 'gateway.example': [9001] } });
    const Ws = w.self.WebSocket as new (u: string) => unknown;
    new Ws('wss://gateway.example:9001/');
    expect(w.sockets).toEqual(['wss://gateway.example:9001/']);
    expect(w.posted[0]).toMatchObject({ api: 'worker.WebSocket', host: 'gateway.example', allowed: true });

    expect(() => new Ws('wss://unregistered.example:9001/')).toThrow(/not a registered Nym entry gateway/);
    expect(w.sockets).toHaveLength(1);
    expect(w.posted[1]).toMatchObject({ api: 'worker.WebSocket', host: 'unregistered.example', allowed: false });
  });

  it('only records WebSockets when pinning is off', () => {
    const w = load({ pinGateways: false });
    new (w.self.WebSocket as new (u: string) => unknown)('wss://gateway.example:9001/');
    expect(w.sockets).toEqual(['wss://gateway.example:9001/']);
    expect(w.posted[0]).toMatchObject({ api: 'worker.WebSocket', host: 'gateway.example', allowed: true });
  });
});
