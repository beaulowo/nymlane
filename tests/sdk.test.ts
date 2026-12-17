import { EventEmitter } from 'node:events';
import { createPublicClient } from 'viem';
import { opBNB } from 'viem/chains';
import { beforeEach, expect, test, vi } from 'vitest';
import { createNymlane } from '../src/sdk/index.js';

let worker: EventEmitter;
const terminate = vi.fn(async () => 0);
const postMessage = vi.fn();

vi.mock('node:worker_threads', () => ({
  Worker: class extends EventEmitter {
    terminate = terminate;
    postMessage = postMessage;
    constructor() {
      super();
      worker = this;
    }
  },
}));

beforeEach(() => {
  vi.clearAllMocks();
});

async function connect(onEgress?: () => void) {
  const ready = createNymlane({ chain: 'bsc', onEgress });
  expect(postMessage).toHaveBeenCalledWith({ id: 0, method: 'start' });
  worker.emit('message', { id: 0 });
  return ready;
}

test('rejects unsupported chains before starting a tunnel', async () => {
  // @ts-expect-error JS consumers can pass an unsupported chain
  await expect(createNymlane({ chain: 'eth' })).rejects.toThrow('Only bsc');
  expect(postMessage).not.toHaveBeenCalled();
});

test('startup failure releases the worker', async () => {
  const ready = createNymlane();
  worker.emit('message', { id: 0, error: 'No tunnel' });
  await expect(ready).rejects.toThrow('No tunnel');
  expect(terminate).toHaveBeenCalledOnce();
});

test('matches concurrent replies by id and isolates telemetry failures', async () => {
  const onEgress = vi.fn(() => { throw new Error('observer failed'); });
  const client = await connect(onEgress);
  const balance = client.getBalance({ address: '0x000000000000000000000000000000000000dEaD' });
  const quote = client.getQuote({ amountBnb: '0.5' });
  expect(postMessage).toHaveBeenLastCalledWith({ id: 2, method: 'quote', amountBnb: '0.5' });
  worker.emit('message', { event: { route: 'mixnet' } });
  worker.emit('message', { id: 2, result: { amountBnb: '0.5' } });
  worker.emit('message', { id: 1, error: 'Mixnet request failed' });
  await expect(balance).rejects.toThrow('Mixnet request failed');
  await expect(quote).resolves.toEqual({ amountBnb: '0.5' });
  expect(onEgress).toHaveBeenCalledOnce();
  expect(postMessage).toHaveBeenCalledTimes(3);
  await client.close();
});

test('close rejects pending and future requests and is idempotent', async () => {
  const client = await connect();
  const pending = client.getQuote();
  const closed = client.close();
  await expect(pending).rejects.toThrow('closed');
  await closed;
  await client.close();
  await expect(client.getQuote()).rejects.toThrow('closed');
  expect(terminate).toHaveBeenCalledOnce();
});

test('unexpected worker exit rejects outstanding calls without retry', async () => {
  const client = await connect();
  const pending = client.getQuote();
  worker.emit('exit', 1);
  await expect(pending).rejects.toThrow('exited');
  expect(postMessage).toHaveBeenCalledTimes(2);
});

test('supports opbnb option, getOpbnbBalance, allowlisted request, and viemTransport', async () => {
  const ready = createNymlane({ chain: 'opbnb' });
  expect(postMessage).toHaveBeenCalledWith({ id: 0, method: 'start' });
  worker.emit('message', { id: 0 });
  const client = await ready;

  const opbnbPromise = client.getOpbnbBalance({
    address: '0x000000000000000000000000000000000000dEaD',
  });
  expect(postMessage).toHaveBeenNthCalledWith(2, {
    id: 1,
    method: 'opbnb',
    address: '0x000000000000000000000000000000000000dEaD',
  });
  worker.emit('message', { id: 1, result: { flowId: 'opbnb-sync', chainId: 204 } });
  await expect(opbnbPromise).resolves.toEqual({ flowId: 'opbnb-sync', chainId: 204 });

  const rpcPromise = client.request<string>({ method: 'eth_chainId' });
  expect(postMessage).toHaveBeenNthCalledWith(3, {
    id: 2,
    method: 'rpc',
    request: { chain: 'opbnb', method: 'eth_chainId' },
  });
  worker.emit('message', { id: 2, result: '0xcc' });
  await expect(rpcPromise).resolves.toBe('0xcc');

  const publicClient = createPublicClient({
    chain: opBNB,
    transport: client.viemTransport(),
  });
  const blockPromise = publicClient.getBlockNumber();
  expect(postMessage).toHaveBeenNthCalledWith(4, {
    id: 3,
    method: 'rpc',
    request: { chain: 'opbnb', method: 'eth_blockNumber' },
  });
  worker.emit('message', { id: 3, result: '0x2a' });
  await expect(blockPromise).resolves.toBe(42n);

  for (const method of ['eth_sign', 'personal_sign', 'eth_accounts', 'eth_sendTransaction']) {
    await expect(client.request({ method })).rejects.toThrow(`Disallowed RPC method: ${method}`);
  }
  await expect(
    // @ts-expect-error JS consumers can pass an unsupported chain
    client.request({ chain: 'eth', method: 'eth_chainId' }),
  ).rejects.toThrow('Unsupported RPC chain');
  await expect(
    publicClient.request({ method: 'eth_sign' as never, params: [] as never }),
  ).rejects.toThrow('Disallowed RPC method: eth_sign');
  expect(postMessage).toHaveBeenCalledTimes(4);

  await client.close();
});
