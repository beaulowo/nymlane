import { describe, expect, it, vi } from 'vitest';
import {
  createPublicClient,
  decodeFunctionData,
  encodeFunctionData,
  encodeFunctionResult,
  erc20Abi,
  getAddress,
  keccak256,
  multicall3Abi,
  pad,
  parseEther,
  toHex,
  type Address,
  type Hex,
} from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { bsc, opBNB } from 'viem/chains';
import { FlowError, TransportError } from '../src/core/errors.js';
import {
  BSC_TESTNET,
  BSC_TESTNET_WBNB,
  MULTICALL3_ADDRESS,
  OPBNB_MAINNET,
  OPBNB_WBNB,
} from '../src/bnb/chains.js';
import { runOpbnbSync } from '../src/bnb/flows/opbnb-sync.js';
import { runTestnetWbnbWrap } from '../src/bnb/flows/testnet-wbnb-wrap.js';
import {
  ALLOWED_SDK_RPC_METHODS,
  assertAllowedSdkRpcMethod,
  createNymlaneViemTransport,
  type NymlaneRpcRequest,
} from '../src/sdk/index.js';
import {
  FakeTransport,
  jsonResult,
  parseRpcBatch,
  rpcTransport,
  type RpcRequestItem,
} from './helpers/fake-transport.js';

const HOLDER = getAddress('0x000000000000000000000000000000000000dEaD');
// Public Hardhat test key #1. Test-only; never funded on any network.
const TEST_KEY = '0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d' as Hex;
const testAccount = privateKeyToAccount(TEST_KEY);
const DEPOSIT_EVENT_TOPIC0 =
  '0xe1fffcc4923d04b559f4d29a8bfc6cda04eb5b0d3c460751c2402c5c5cc9109c' as Hex;

const encodeAggregate3Result = (
  subcalls: readonly { success: boolean; returnData: Hex }[],
): Hex =>
  encodeFunctionResult({
    abi: multicall3Abi,
    functionName: 'aggregate3',
    result: subcalls,
  });

const encodeUint256Result = (value: bigint): Hex =>
  encodeFunctionResult({
    abi: erc20Abi,
    functionName: 'balanceOf',
    result: value,
  });

describe('opbnb-sync flow', () => {
  it('verifies opBNB chain id and decodes native + WBNB via a single Multicall3 batch', async () => {
    const progress: string[] = [];
    const nativeBalance = parseEther('1.25');
    const wbnbBalance = parseEther('0.75');

    const transport = rpcTransport((items) =>
      items.map((item) => {
        switch (item.method) {
          case 'eth_chainId':
            return { jsonrpc: '2.0', id: item.id, result: '0xcc' };
          case 'eth_blockNumber':
            return { jsonrpc: '2.0', id: item.id, result: '0x200' };
          case 'eth_gasPrice':
            return { jsonrpc: '2.0', id: item.id, result: '0xf4240' }; // 0.001 gwei
          case 'eth_call':
            return {
              jsonrpc: '2.0',
              id: item.id,
              result: encodeAggregate3Result([
                { success: true, returnData: encodeUint256Result(nativeBalance) },
                { success: true, returnData: encodeUint256Result(wbnbBalance) },
              ]),
            };
          default:
            throw new Error(`unexpected method ${item.method}`);
        }
      }),
    );

    const result = await runOpbnbSync(
      { address: HOLDER },
      {
        transport,
        progress: (event) => progress.push(`${event.step}:${event.status}`),
      },
    );

    expect(transport.requests).toHaveLength(1);
    expect(transport.requests[0]!.url).toBe(OPBNB_MAINNET.rpcUrl);
    expect(transport.requests[0]!.meta).toMatchObject({
      flowId: 'opbnb-sync',
      step: 'batch:opbnb-multicall3',
    });

    const items = parseRpcBatch(transport.requests[0]!.init);
    expect(items.map((item) => item.method)).toEqual([
      'eth_chainId',
      'eth_blockNumber',
      'eth_gasPrice',
      'eth_call',
    ]);

    const callParam = items[3]!.params[0] as { to: Address; data: Hex };
    expect(getAddress(callParam.to)).toBe(getAddress(MULTICALL3_ADDRESS));
    const decodedMulticall = decodeFunctionData({
      abi: multicall3Abi,
      data: callParam.data,
    });
    expect(decodedMulticall.functionName).toBe('aggregate3');
    const subcalls = decodedMulticall.args[0];
    expect(subcalls).toEqual([
      {
        target: getAddress(MULTICALL3_ADDRESS),
        allowFailure: false,
        callData: encodeFunctionData({
          abi: multicall3Abi,
          functionName: 'getEthBalance',
          args: [HOLDER],
        }),
      },
      {
        target: getAddress(OPBNB_WBNB),
        allowFailure: false,
        callData: encodeFunctionData({
          abi: erc20Abi,
          functionName: 'balanceOf',
          args: [HOLDER],
        }),
      },
    ]);

    expect(result).toEqual({
      flowId: 'opbnb-sync',
      route: 'mixnet',
      chain: OPBNB_MAINNET.name,
      chainId: 204,
      address: HOLDER,
      blockNumber: '512',
      gasPriceWei: '1000000',
      gasPriceGwei: '0.001',
      native: {
        symbol: 'BNB',
        raw: nativeBalance.toString(),
        formatted: '1.25',
      },
      wbnb: {
        symbol: 'WBNB',
        address: getAddress(OPBNB_WBNB),
        raw: wbnbBalance.toString(),
        formatted: '0.75',
      },
      multicall3: getAddress(MULTICALL3_ADDRESS),
      multicall3Verified: true,
    });
    expect(progress).toEqual(['opbnb-multicall:started', 'opbnb-multicall:done']);
  });

  it('refuses when eth_chainId is not opBNB Mainnet (204)', async () => {
    const transport = rpcTransport((items) =>
      items.map((item) => {
        if (item.method === 'eth_chainId') {
          return { jsonrpc: '2.0', id: item.id, result: '0x38' };
        }
        if (item.method === 'eth_call') {
          return {
            jsonrpc: '2.0',
            id: item.id,
            result: encodeAggregate3Result([
              { success: true, returnData: encodeUint256Result(0n) },
              { success: true, returnData: encodeUint256Result(0n) },
            ]),
          };
        }
        return { jsonrpc: '2.0', id: item.id, result: '0x1' };
      }),
    );

    await expect(runOpbnbSync({ address: HOLDER }, { transport })).rejects.toThrow(
      /does not match opBNB Mainnet \(204\)/,
    );
    expect(transport.requests).toHaveLength(1);
  });

  it('rejects an invalid address before any network request', async () => {
    const transport = new FakeTransport(() => jsonResult([]));
    await expect(
      runOpbnbSync({ address: 'bad-address' as Address }, { transport }),
    ).rejects.toBeInstanceOf(FlowError);
    expect(transport.requests).toHaveLength(0);
  });

  it('fails with FlowError if any Multicall3 subcall returns success: false', async () => {
    const transport = rpcTransport((items) =>
      items.map((item) => {
        if (item.method === 'eth_chainId') {
          return { jsonrpc: '2.0', id: item.id, result: '0xcc' };
        }
        if (item.method === 'eth_call') {
          return {
            jsonrpc: '2.0',
            id: item.id,
            result: encodeAggregate3Result([
              { success: true, returnData: encodeUint256Result(1n) },
              { success: false, returnData: '0x' },
            ]),
          };
        }
        return { jsonrpc: '2.0', id: item.id, result: '0x1' };
      }),
    );

    await expect(runOpbnbSync({ address: HOLDER }, { transport })).rejects.toBeInstanceOf(FlowError);
  });
});

describe('testnet-wbnb-wrap flow', () => {
  const value = parseEther('0.00001');
  const gasPrice = 100_000_000n; // 0.1 gwei
  const estimate = 45_000n;
  const gas = 54_000n; // estimate + 20% headroom
  const balance = parseEther('0.1');
  const wbnbBefore = parseEther('0.002');
  const wbnbAfter = wbnbBefore + value;

  function preflightHandler(
    overrides: Partial<Record<string, unknown>> = {},
  ): (item: RpcRequestItem) => { jsonrpc: string; id: number; result?: unknown; error?: unknown } {
    return (item) => {
      if (item.method in overrides) {
        const override = overrides[item.method];
        return override && typeof override === 'object' && 'error' in override
          ? { jsonrpc: '2.0', id: item.id, ...(override as object) }
          : { jsonrpc: '2.0', id: item.id, result: override };
      }
      switch (item.method) {
        case 'eth_chainId':
          return { jsonrpc: '2.0', id: item.id, result: '0x61' };
        case 'eth_getTransactionCount':
          return { jsonrpc: '2.0', id: item.id, result: '0x7' };
        case 'eth_gasPrice':
          return { jsonrpc: '2.0', id: item.id, result: toHex(gasPrice) };
        case 'eth_estimateGas':
          return { jsonrpc: '2.0', id: item.id, result: toHex(estimate) };
        case 'eth_getBalance':
          return { jsonrpc: '2.0', id: item.id, result: toHex(balance) };
        case 'eth_call':
          return { jsonrpc: '2.0', id: item.id, result: encodeUint256Result(wbnbBefore) };
        default:
          throw new Error(`unexpected preflight method ${item.method}`);
      }
    };
  }

  const expectedRaw = async (): Promise<Hex> =>
    testAccount.signTransaction({
      type: 'legacy',
      chainId: BSC_TESTNET.id,
      nonce: 7,
      gas,
      gasPrice,
      to: getAddress(BSC_TESTNET_WBNB),
      value,
      data: '0xd0e30db0',
    });

  function receiptBatch(hash: Hex, customLogs?: unknown[]) {
    return (items: RpcRequestItem[]) =>
      items.map((item) => {
        if (item.method === 'eth_getTransactionReceipt') {
          return {
            jsonrpc: '2.0',
            id: item.id,
            result: {
              transactionHash: hash,
              blockNumber: '0x20',
              status: '0x1',
              gasUsed: toHex(43_000n),
              effectiveGasPrice: toHex(gasPrice),
              from: testAccount.address,
              to: BSC_TESTNET_WBNB,
              logs: customLogs ?? [
                {
                  address: BSC_TESTNET_WBNB,
                  topics: [DEPOSIT_EVENT_TOPIC0, pad(testAccount.address, { size: 32 })],
                  data: pad(toHex(value), { size: 32 }),
                },
              ],
            },
          };
        }
        if (item.method === 'eth_getTransactionByHash') {
          return {
            jsonrpc: '2.0',
            id: item.id,
            result: {
              hash,
              from: testAccount.address,
              to: BSC_TESTNET_WBNB,
              value: toHex(value),
              nonce: '0x7',
            },
          };
        }
        throw new Error(`unexpected receipt method ${item.method}`);
      });
  }

  it('runs preflight, signs WBNB deposit() locally, verifies Deposit log, and reads WBNB delta', async () => {
    const raw = await expectedRaw();
    const hash = keccak256(raw);

    const transport = rpcTransport((items, meta) => {
      if (meta.step === 'post-tx:wbnb-balance') {
        expect(items).toHaveLength(1);
        expect(items[0]!.method).toBe('eth_call');
        return [{ jsonrpc: '2.0', id: items[0]!.id, result: encodeUint256Result(wbnbAfter) }];
      }
      const step = items[0]?.method;
      if (step === 'eth_getTransactionReceipt' || step === 'eth_getTransactionByHash') {
        return receiptBatch(hash)(items);
      }
      if (step === 'eth_sendRawTransaction') {
        expect(items).toHaveLength(1);
        expect(items[0]!.params).toEqual([raw]);
        return [{ jsonrpc: '2.0', id: items[0]!.id, result: hash }];
      }
      return items.map((item) => preflightHandler()(item));
    });

    const result = await runTestnetWbnbWrap(
      { privateKey: TEST_KEY },
      { transport },
    );

    expect(transport.requests).toHaveLength(4);
    expect(transport.requests.map((request) => request.meta.step)).toEqual([
      'batch:wbnb-preflight',
      'broadcast-raw-transaction',
      'batch:receipt-poll-1',
      'post-tx:wbnb-balance',
    ]);
    expect(transport.requests.every((request) => request.url === BSC_TESTNET.rpcUrl)).toBe(true);

    const preflight = parseRpcBatch(transport.requests[0]!.init);
    expect(preflight.map((item) => item.method)).toEqual([
      'eth_chainId',
      'eth_getTransactionCount',
      'eth_gasPrice',
      'eth_estimateGas',
      'eth_getBalance',
      'eth_call',
    ]);
    expect(preflight[3]!.params[0]).toEqual({
      from: testAccount.address,
      to: getAddress(BSC_TESTNET_WBNB),
      value: toHex(value),
      data: '0xd0e30db0',
    });

    expect(result).toEqual({
      flowId: 'testnet-wbnb-wrap',
      route: 'mixnet',
      chain: BSC_TESTNET.name,
      chainId: 97,
      status: 'success',
      transactionHash: hash,
      explorerUrl: `https://testnet.bscscan.com/tx/${hash}`,
      blockNumber: '32',
      from: testAccount.address,
      contract: getAddress(BSC_TESTNET_WBNB),
      method: 'deposit()',
      value: {
        raw: value.toString(),
        formatted: '0.00001',
        symbol: 'tBNB',
      },
      wbnbBefore: {
        raw: wbnbBefore.toString(),
        formatted: '0.002',
        symbol: 'WBNB',
      },
      wbnbAfter: {
        raw: wbnbAfter.toString(),
        formatted: '0.00201',
        symbol: 'WBNB',
      },
      wbnbDelta: {
        raw: value.toString(),
        formatted: '0.00001',
        symbol: 'WBNB',
      },
      depositEventVerified: true,
      nonce: 7,
      gasUsed: '43000',
      effectiveGasPriceWei: gasPrice.toString(),
      effectiveGasPriceGwei: '0.1',
      fee: {
        raw: (43_000n * gasPrice).toString(),
        formatted: '0.0000043',
        symbol: 'tBNB',
      },
      broadcast: 'accepted',
      polls: 1,
      pollErrors: 0,
      receiptTimeoutMs: 180_000,
    });
  });

  it('previews wrap details via confirm and cancels before signing when declined', async () => {
    const transport = rpcTransport((items) => items.map(preflightHandler()));
    const stages: string[] = [];

    await expect(
      runTestnetWbnbWrap(
        {
          privateKey: TEST_KEY,
          confirm: async (review) => {
            expect(review).toEqual({
              from: testAccount.address,
              contract: getAddress(BSC_TESTNET_WBNB),
              method: 'deposit()',
              amount: '0.00001',
              balance: '0.1',
              wbnbBefore: '0.002',
              maxFee: '0.0000054',
              minimumRemaining: '0.0999846',
              nonce: 7,
            });
            return false;
          },
        },
        { transport, progress: (event) => stages.push(event.step) },
      ),
    ).rejects.toThrow(/cancelled/);

    expect(stages).not.toContain('sign');
    expect(transport.requests).toHaveLength(1);
  });

  it('rejects missing or mismatched Deposit event logs', async () => {
    const raw = await expectedRaw();
    const hash = keccak256(raw);

    for (const logs of [
      [],
      [
        {
          address: BSC_TESTNET_WBNB,
          topics: [DEPOSIT_EVENT_TOPIC0, pad(testAccount.address, { size: 32 })],
          data: pad(toHex(1n), { size: 32 }),
        },
      ],
    ]) {
      const transport = rpcTransport((items) => {
        const step = items[0]?.method;
        if (step === 'eth_getTransactionReceipt' || step === 'eth_getTransactionByHash') {
          return receiptBatch(hash, logs)(items);
        }
        if (step === 'eth_sendRawTransaction') {
          return [{ jsonrpc: '2.0', id: items[0]!.id, result: hash }];
        }
        return items.map((item) => preflightHandler()(item));
      });

      await expect(
        runTestnetWbnbWrap({ privateKey: TEST_KEY }, { transport }),
      ).rejects.toThrow(/missing a verified WBNB Deposit log/);
    }
  });

  it('reconciles a timed-out broadcast without rebroadcasting', async () => {
    const raw = await expectedRaw();
    const hash = keccak256(raw);
    let broadcasts = 0;

    const transport = new FakeTransport((_url, init, meta) => {
      const items = parseRpcBatch(init);
      if (meta.step === 'post-tx:wbnb-balance') {
        return jsonResult([{ jsonrpc: '2.0', id: items[0]!.id, result: encodeUint256Result(wbnbAfter) }]);
      }
      const step = items[0]?.method;
      if (step === 'eth_getTransactionReceipt' || step === 'eth_getTransactionByHash') {
        return jsonResult(receiptBatch(hash)(items));
      }
      if (step === 'eth_sendRawTransaction') {
        broadcasts += 1;
        throw new TransportError('mixnet request timed out', 'data-seed-prebsc-2-s1.bnbchain.org');
      }
      return jsonResult(items.map((item) => preflightHandler()(item)));
    });

    const result = await runTestnetWbnbWrap({ privateKey: TEST_KEY }, { transport });
    expect(broadcasts).toBe(1);
    expect(result.broadcast).toBe('ambiguous-timeout-reconciled');
    expect(result.depositEventVerified).toBe(true);
    expect(result.wbnbDelta.raw).toBe(value.toString());
  });

  it('refuses wrong chain id, insufficient balance, and invalid inputs before network calls', async () => {
    const wrongChain = rpcTransport((items) =>
      items.map((item) => preflightHandler({ eth_chainId: '0x1' })(item)),
    );
    await expect(
      runTestnetWbnbWrap({ privateKey: TEST_KEY }, { transport: wrongChain }),
    ).rejects.toThrow(/does not match BSC testnet \(97\)/);
    expect(wrongChain.requests).toHaveLength(1);

    const lowBalance = rpcTransport((items) =>
      items.map((item) => preflightHandler({ eth_getBalance: '0x1' })(item)),
    );
    await expect(
      runTestnetWbnbWrap({ privateKey: TEST_KEY }, { transport: lowBalance }),
    ).rejects.toThrow(/Insufficient testnet balance/);
    expect(lowBalance.requests).toHaveLength(1);

    const emptyTransport = new FakeTransport(() => jsonResult([]));
    await expect(
      runTestnetWbnbWrap({ privateKey: '0x1234' as Hex }, { transport: emptyTransport }),
    ).rejects.toBeInstanceOf(FlowError);
    await expect(
      runTestnetWbnbWrap({ privateKey: TEST_KEY, amountTbnb: '0' }, { transport: emptyTransport }),
    ).rejects.toBeInstanceOf(FlowError);
    await expect(
      runTestnetWbnbWrap({ privateKey: TEST_KEY, amountTbnb: '0.011' }, { transport: emptyTransport }),
    ).rejects.toThrow(/safety cap/);
    expect(emptyTransport.requests).toHaveLength(0);
  });
});

describe('createNymlaneViemTransport', () => {
  it('forwards viem createPublicClient calls through client.request for bsc and opBNB', async () => {
    const requestMock = vi.fn(async ({ method }: NymlaneRpcRequest) => {
      switch (method) {
        case 'eth_chainId':
          return '0xcc';
        case 'eth_blockNumber':
          return '0x12c';
        case 'eth_getBalance':
          return toHex(parseEther('2.5'));
        case 'eth_call':
          return encodeUint256Result(parseEther('4'));
        default:
          throw new Error(`unexpected ${method}`);
      }
    });
    const clientStub = {
      request: <T = unknown>(input: NymlaneRpcRequest): Promise<T> =>
        requestMock(input) as Promise<T>,
    };

    const opbnbClient = createPublicClient({
      chain: opBNB,
      transport: createNymlaneViemTransport(clientStub, { chain: 'opbnb' }),
    });

    await expect(opbnbClient.getChainId()).resolves.toBe(204);
    await expect(opbnbClient.getBlockNumber()).resolves.toBe(300n);
    await expect(opbnbClient.getBalance({ address: HOLDER })).resolves.toBe(parseEther('2.5'));
    await expect(
      opbnbClient.readContract({
        address: OPBNB_WBNB,
        abi: erc20Abi,
        functionName: 'balanceOf',
        args: [HOLDER],
      }),
    ).resolves.toBe(parseEther('4'));

    expect(requestMock.mock.calls.map(([arg]) => [arg.chain, arg.method])).toEqual([
      ['opbnb', 'eth_chainId'],
      ['opbnb', 'eth_blockNumber'],
      ['opbnb', 'eth_getBalance'],
      ['opbnb', 'eth_call'],
    ]);

    const bscClient = createPublicClient({
      chain: bsc,
      transport: createNymlaneViemTransport(clientStub),
    });
    await bscClient.getBlockNumber();
    expect(requestMock).toHaveBeenLastCalledWith({
      chain: 'bsc',
      method: 'eth_blockNumber',
    });
  });

  it('does not retry failed mixnet requests (retryCount: 0) and enforces RPC allowlist', async () => {
    const failingRequest = vi.fn(async () => {
      throw new Error('mixnet transport timeout');
    });
    const publicClient = createPublicClient({
      chain: bsc,
      transport: createNymlaneViemTransport({ request: failingRequest }),
    });

    await expect(publicClient.getBlockNumber()).rejects.toThrow(/mixnet transport timeout/);
    expect(failingRequest).toHaveBeenCalledTimes(1);

    for (const allowed of ALLOWED_SDK_RPC_METHODS) {
      expect(() => assertAllowedSdkRpcMethod(allowed)).not.toThrow();
    }
    for (const blocked of ['eth_sign', 'personal_sign', 'eth_accounts', 'eth_sendTransaction']) {
      expect(() => assertAllowedSdkRpcMethod(blocked)).toThrow(`Disallowed RPC method: ${blocked}`);
      await expect(
        publicClient.request({ method: blocked as never, params: [] as never }),
      ).rejects.toThrow(`Disallowed RPC method: ${blocked}`);
    }
    expect(failingRequest).toHaveBeenCalledTimes(1);
  });
});
