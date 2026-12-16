import { mkdtemp, readFile, stat } from 'node:fs/promises';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { KeyConfig, OHTTPClient } from 'ohttp-ts';
import { readFastBalance, type FastBalance } from '../src/fast/client.js';
import { createGatewayHandler, readOnlyTestnetTransport, type BalanceReader } from '../src/fast/gateway.js';
import { loadOrCreateGatewayKey } from '../src/fast/keys.js';
import { serveFetchHandler } from '../src/fast/node-http.js';
import { FAST_INNER_URL, FAST_SUITE, OHTTP_REQ, assertEndpoint, bytesToBase64 } from '../src/fast/protocol.js';
import { createRelayHandler } from '../src/fast/relay.js';
import { BSC_TESTNET } from '../src/bnb/chains.js';
import { runTestnetBalance } from '../src/bnb/flows/testnet-balance.js';
import { rpcTransport } from './helpers/fake-transport.js';

const ADDRESS = '0x1111111111111111111111111111111111111111' as const;
const servers: Server[] = [];
afterEach(() => {
  for (const s of servers.splice(0)) s.close();
});

function balance(address: string): FastBalance {
  return { chainId: 97, address: address as `0x${string}`, blockNumber: '16', native: { symbol: 'tBNB', raw: '1', formatted: '0.000000000000000001' } };
}

async function listen(handler: (r: Request) => Promise<Response>): Promise<string> {
  const server = serveFetchHandler(handler, 0, '127.0.0.1');
  servers.push(server);
  await new Promise((resolve) => server.once('listening', resolve));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}/ohttp`;
}

async function stack(readBalance: BalanceReader, extra: { isReady?: () => boolean } = {}) {
  const { keyConfig, publicConfig } = await loadOrCreateGatewayKey();
  let seen: Request | undefined;
  const gatewayHandler = createGatewayHandler({ keyConfig, readBalance, ...extra });
  const gatewayUrl = await listen(async (r) => {
    seen = r.clone();
    return gatewayHandler(r);
  });
  const relayUrl = await listen(createRelayHandler({ gatewayUrl }));
  return { relayUrl, publicConfig, keyConfig, seenAtGateway: () => seen };
}

describe('fast OHTTP balance', () => {
  it('round trips through two loopback processes-in-miniature', async () => {
    const reader = vi.fn(async (address: `0x${string}`) => balance(address));
    const { relayUrl, publicConfig, seenAtGateway } = await stack(reader);
    const result = await readFastBalance(ADDRESS, relayUrl, publicConfig);
    expect(result).toMatchObject({ chainId: 97, blockNumber: '16', native: { symbol: 'tBNB' } });
    expect(reader).toHaveBeenCalledWith(ADDRESS);

    // The gateway gets only the content type and ciphertext; the address never crosses the relay in clear.
    const seen = seenAtGateway()!;
    const names: string[] = [];
    seen.headers.forEach((_, k) => names.push(k));
    expect(names.filter((k) => k !== 'content-length')).toEqual(['content-type']);
    const wire = new Uint8Array(await seen.arrayBuffer());
    expect(Buffer.from(wire).toString('latin1')).not.toContain(ADDRESS.slice(2));
  });

  it('fails closed on a wrong pinned key, gateway errors and a cold tunnel', async () => {
    const { relayUrl } = await stack(async () => {
      throw new Error('upstream secret detail');
    });
    const other = await loadOrCreateGatewayKey();
    await expect(readFastBalance(ADDRESS, relayUrl, other.publicConfig)).rejects.toThrow(/HTTP 502/);

    const failing = await stack(async () => {
      throw new Error('upstream secret detail https://rpc');
    });
    const err = await readFastBalance(ADDRESS, failing.relayUrl, failing.publicConfig).then(() => new Error('resolved'), (e: Error) => e);
    expect(err.message).toMatch(/mixnet/);
    expect(err.message).not.toMatch(/secret|rpc/);

    const cold = await stack(async (a) => balance(a), { isReady: () => false });
    await expect(readFastBalance(ADDRESS, cold.relayUrl, cold.publicConfig)).rejects.toThrow(/HTTP 503/);
  });

  it('rejects a gateway answer for another address', async () => {
    const { relayUrl, publicConfig } = await stack(async () => balance('0x2222222222222222222222222222222222222222'));
    await expect(readFastBalance(ADDRESS, relayUrl, publicConfig)).rejects.toThrow(/unexpected/);
  });

  it('rejects an inconsistent amount or malformed block', async () => {
    for (const value of [{ ...balance(ADDRESS), blockNumber: 'NaN' },
      { ...balance(ADDRESS), native: { ...balance(ADDRESS).native, formatted: '5' } }]) {
      const { relayUrl, publicConfig } = await stack(async () => value);
      await expect(readFastBalance(ADDRESS, relayUrl, publicConfig)).rejects.toThrow(/unexpected/);
    }
  });

  it('gateway refuses other inner resources and bad addresses', async () => {
    const { keyConfig, publicConfig } = await loadOrCreateGatewayKey();
    const reader = vi.fn(async (a: `0x${string}`) => balance(a));
    const handle = createGatewayHandler({ keyConfig, readBalance: reader });
    const client = new OHTTPClient(FAST_SUITE, KeyConfig.parse(Buffer.from(publicConfig, 'base64')));
    const send = async (url: string, body: string) => {
      const { init, context } = await client.encapsulateRequest(new Request(url, { method: 'POST', body }));
      return context.decapsulateResponse(await handle(new Request('http://g/ohttp', init)));
    };
    expect((await send('https://gateway.nymlane/sign', JSON.stringify({ address: ADDRESS }))).status).toBe(404);
    expect((await send(FAST_INNER_URL, JSON.stringify({ address: '0x12' }))).status).toBe(400);
    expect((await send(FAST_INNER_URL, 'x'.repeat(400))).status).toBe(413);
    expect(reader).not.toHaveBeenCalled();
    expect((await handle(new Request('http://g/ohttp', { method: 'POST', body: 'nope' }))).status).toBe(415);
  });

  it('relay forwards only ciphertext and content type to its fixed gateway', async () => {
    const calls: [string, RequestInit][] = [];
    const fetchImpl = (async (url: string, init: RequestInit) => {
      calls.push([url, init]);
      return new Response(new Uint8Array([1, 2]), { headers: { 'content-type': 'message/ohttp-res' } });
    }) as typeof fetch;
    const relay = createRelayHandler({ gatewayUrl: 'https://gateway.example/ohttp', fetchImpl });
    const res = await relay(new Request('http://r/ohttp?target=https://evil.example', {
      method: 'POST',
      headers: { 'content-type': OHTTP_REQ, cookie: 'a=b', 'x-forwarded-for': '1.2.3.4' },
      body: new Uint8Array([9]),
    }));
    expect(res.status).toBe(200);
    expect(res.headers.get('access-control-allow-origin')).toBe('*');
    expect(calls).toHaveLength(1);
    expect(calls[0]![0]).toBe('https://gateway.example/ohttp');
    expect(calls[0]![1]).toMatchObject({ method: 'POST', headers: { 'content-type': OHTTP_REQ }, redirect: 'error' });
    expect((await relay(new Request('http://r/ohttp', { method: 'POST', headers: { 'content-type': OHTTP_REQ }, body: new Uint8Array(9000) }))).status).toBe(413);
    expect((await relay(new Request('http://r/other', { method: 'POST' }))).status).toBe(404);
  });

  it('allows plain http only on loopback', () => {
    expect(() => assertEndpoint('http://127.0.0.1:1/ohttp')).not.toThrow();
    expect(() => assertEndpoint('http://localhost/ohttp')).not.toThrow();
    expect(() => assertEndpoint('https://relay.example/ohttp')).not.toThrow();
    expect(() => assertEndpoint('http://127.evil.example/ohttp')).toThrow();
    expect(() => assertEndpoint('https://relay.example/ohttp?tracking=id')).toThrow();
    expect(() => assertEndpoint('http://relay.example/ohttp')).toThrow(/https/);
    expect(() => assertEndpoint('https://u:p@relay.example/ohttp')).toThrow();
    expect(() => createRelayHandler({ gatewayUrl: 'http://10.0.0.1/ohttp' })).toThrow(/https/);
  });

  it('read-only transport allows only bounded testnet balance RPCs', async () => {
    const inner = rpcTransport((items) => items.map(({ id }, i) => ({ id, jsonrpc: '2.0', result: ['0x61', '0x10', '0x1'][i] })));
    const t = readOnlyTestnetTransport(inner);
    await expect(runTestnetBalance(ADDRESS, { transport: t })).resolves.toMatchObject({ chainId: 97 });
    await expect(t.request(BSC_TESTNET.rpcUrl, { method: 'POST', body: '{}' }, { flowId: 'x', step: 'y', rpcMethods: ['eth_sendRawTransaction'] })).rejects.toThrow(/read-only/);
    await expect(t.request(BSC_TESTNET.rpcUrl, { method: 'POST', body: '[{"method":"eth_sendRawTransaction"}]' },
      { flowId: 'x', step: 'y', rpcMethods: ['eth_chainId'] })).rejects.toThrow(/read-only/);
    await expect(t.request('https://bsc-dataseed.bnbchain.org', { method: 'POST' }, { flowId: 'x', step: 'y', rpcMethods: ['eth_chainId'] })).rejects.toThrow(/testnet RPC/);
  });

  it('persists the gateway key with 0600 and writes the public config', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'nymlane-fast-'));
    const file = join(dir, 'gateway.key');
    const first = await loadOrCreateGatewayKey(file);
    const again = await loadOrCreateGatewayKey(file);
    expect(again.publicConfig).toBe(first.publicConfig);
    expect((await readFile(`${file}.public`, 'utf8')).trim()).toBe(first.publicConfig);
    expect((await stat(file)).mode & 0o777).toBe(0o600);
    expect(bytesToBase64(KeyConfig.serialize(first.keyConfig))).toBe(first.publicConfig);
  });
});
