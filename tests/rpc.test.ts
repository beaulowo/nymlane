import { describe, expect, it } from 'vitest';
import { RpcError } from '../src/core/errors.js';
import { BSC_MAINNET } from '../src/bnb/chains.js';
import { BnbRpcClient } from '../src/bnb/rpc.js';
import { FakeTransport, jsonResult } from './helpers/fake-transport.js';

function makeRpc(transport: FakeTransport): BnbRpcClient {
  return new BnbRpcClient({ transport, chain: BSC_MAINNET, flowId: 'test-flow' });
}

describe('BnbRpcClient', () => {
  it('sends one batched HTTPS request and maps responses by id regardless of order', async () => {
    const transport = new FakeTransport(() =>
      jsonResult([
        { jsonrpc: '2.0', id: 2, result: '0x2' },
        { jsonrpc: '2.0', id: 1, result: '0x1' },
      ]),
    );
    const rpc = makeRpc(transport);
    const results = await rpc.batch<[string, string]>(
      [
        { method: 'eth_blockNumber' },
        { method: 'eth_getBalance', params: ['0xabc', 'latest'] },
      ],
      'batch:two',
    );
    expect(results).toEqual(['0x1', '0x2']);
    expect(transport.requests).toHaveLength(1);
    const request = transport.requests[0]!;
    expect(request.url).toBe(BSC_MAINNET.rpcUrl);
    expect(request.init.method).toBe('POST');
    expect(request.init.headers?.['content-type']).toBe('application/json');
    expect(request.meta).toEqual({
      flowId: 'test-flow',
      step: 'batch:two',
      rpcMethods: ['eth_blockNumber', 'eth_getBalance'],
    });
    const body = JSON.parse(request.init.body ?? '[]') as Array<Record<string, unknown>>;
    expect(body).toEqual([
      { jsonrpc: '2.0', id: 1, method: 'eth_blockNumber', params: [] },
      { jsonrpc: '2.0', id: 2, method: 'eth_getBalance', params: ['0xabc', 'latest'] },
    ]);
  });

  it('returns an empty batch without touching the transport', async () => {
    const transport = new FakeTransport(() => jsonResult([]));
    const rpc = makeRpc(transport);
    await expect(rpc.batch([], 'empty')).resolves.toEqual([]);
    expect(transport.requests).toHaveLength(0);
  });

  it('surfaces JSON-RPC errors with method, code and data', async () => {
    const transport = new FakeTransport(() =>
      jsonResult([
        {
          jsonrpc: '2.0',
          id: 1,
          error: { code: 3, message: 'execution reverted: 0x', data: '0xdead' },
        },
      ]),
    );
    const rpc = makeRpc(transport);
    const error = await rpc.call('eth_call', [{}, 'latest']).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(RpcError);
    expect(error).toMatchObject({ method: 'eth_call', code: 3, data: '0xdead' });
    expect((error as Error).message).toContain('execution reverted');
  });

  it('rejects when a batch response item is missing', async () => {
    const transport = new FakeTransport(() =>
      jsonResult([{ jsonrpc: '2.0', id: 1, result: '0x1' }]),
    );
    const rpc = makeRpc(transport);
    await expect(
      rpc.batch([{ method: 'eth_blockNumber' }, { method: 'eth_gasPrice' }], 'missing'),
    ).rejects.toThrow(/missing JSON-RPC response item for id 2/);
  });

  it('rejects when an item has neither result nor error', async () => {
    const transport = new FakeTransport(() => jsonResult([{ jsonrpc: '2.0', id: 1 }]));
    const rpc = makeRpc(transport);
    await expect(rpc.call('eth_blockNumber')).rejects.toThrow(/neither result nor error/);
  });

  it('rejects non-2xx HTTP responses', async () => {
    const transport = new FakeTransport(() => jsonResult('upstream down', 502));
    const rpc = makeRpc(transport);
    await expect(rpc.call('eth_blockNumber')).rejects.toThrow(/returned HTTP 502/);
  });

  it('rejects non-JSON bodies', async () => {
    const transport = new FakeTransport(() => jsonResult('<html>rate limited</html>'));
    const rpc = makeRpc(transport);
    await expect(rpc.call('eth_blockNumber')).rejects.toThrow(/non-JSON body/);
  });

  it('accepts a single JSON-RPC object as well as an array', async () => {
    const transport = new FakeTransport(() =>
      jsonResult({ jsonrpc: '2.0', id: 1, result: '0x38' }),
    );
    const rpc = makeRpc(transport);
    await expect(rpc.call('eth_chainId')).resolves.toBe('0x38');
  });
});
