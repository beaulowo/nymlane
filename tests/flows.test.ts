import { describe, expect, it } from 'vitest';
import {
  encodeFunctionData,
  encodeFunctionResult,
  erc20Abi,
  formatUnits,
  getAddress,
  keccak256,
  parseAbi,
  parseEther,
  toHex,
  type Address,
  type Hex,
} from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { FlowError, TransportError } from '../src/core/errors.js';
import {
  BSC_MAINNET,
  BSC_TESTNET,
  BSC_TOKENS,
  DEFILLAMA_BNB_PRICE_URL,
  PANCAKE_V2_ROUTER,
} from '../src/bnb/chains.js';
import { runAgentQuote } from '../src/bnb/flows/agent-quote.js';
import { runBalanceSync } from '../src/bnb/flows/balance-sync.js';
import { runTestnetTransfer } from '../src/bnb/flows/testnet-transfer.js';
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
const RECIPIENT = getAddress('0x000000000000000000000000000000000000bEEF');

const pancakeRouterAbi = parseAbi([
  'function getAmountsOut(uint256 amountIn, address[] path) view returns (uint256[] amounts)',
]);

const balanceOfResult = (amount: bigint): Hex =>
  encodeFunctionResult({ abi: erc20Abi, functionName: 'balanceOf', result: amount });

const amountsOutResult = (amounts: readonly bigint[]): Hex =>
  encodeFunctionResult({
    abi: pancakeRouterAbi,
    functionName: 'getAmountsOut',
    result: amounts as unknown as readonly [bigint, ...bigint[]],
  });

describe('balance-sync flow', () => {
  it('reads block, native balance, nonce and three BEP-20 balances in one batch', async () => {
    const progress: string[] = [];
    const transport = rpcTransport((items) =>
      items.map((item) => {
        switch (item.method) {
          case 'eth_blockNumber':
            return { jsonrpc: '2.0', id: item.id, result: '0x64' };
          case 'eth_getBalance':
            return { jsonrpc: '2.0', id: item.id, result: '0xde0b6b3a7640000' };
          case 'eth_getTransactionCount':
            return { jsonrpc: '2.0', id: item.id, result: '0x5' };
          case 'eth_call': {
            const call = item.params[0] as { to: string };
            const amount =
              call.to.toLowerCase() === BSC_TOKENS.WBNB.address.toLowerCase()
                ? 27n * 10n ** 18n
                : call.to.toLowerCase() === BSC_TOKENS.USDT.address.toLowerCase()
                  ? 1234n * 10n ** 18n
                  : 0n;
            return { jsonrpc: '2.0', id: item.id, result: balanceOfResult(amount) };
          }
          default:
            throw new Error(`unexpected method ${item.method}`);
        }
      }),
    );

    const result = await runBalanceSync(
      { address: HOLDER },
      {
        transport,
        progress: (event) => progress.push(`${event.step}:${event.status}`),
      },
    );

    expect(transport.requests).toHaveLength(1);
    expect(transport.requests[0]!.url).toBe(BSC_MAINNET.rpcUrl);
    expect(transport.requests[0]!.meta).toMatchObject({
      flowId: 'balance-sync',
      step: 'batch:balances+nonce',
    });
    const items = parseRpcBatch(transport.requests[0]!.init);
    expect(items.map((item) => item.method)).toEqual([
      'eth_blockNumber',
      'eth_getBalance',
      'eth_getTransactionCount',
      'eth_call',
      'eth_call',
      'eth_call',
    ]);
    // ERC-20 balanceOf calldata targets the holder, not a hardcoded address.
    for (const [index, token] of [BSC_TOKENS.WBNB, BSC_TOKENS.USDT, BSC_TOKENS.CAKE].entries()) {
      expect(items[3 + index]!.params[0]).toEqual({
        to: token.address,
        data: encodeFunctionData({ abi: erc20Abi, functionName: 'balanceOf', args: [HOLDER] }),
      });
    }

    expect(result).toMatchObject({
      flowId: 'balance-sync',
      route: 'mixnet',
      chainId: 56,
      address: HOLDER,
      blockNumber: '100',
      nonce: 5,
      native: { symbol: 'BNB', raw: '1000000000000000000', formatted: '1' },
    });
    expect(result.tokens.map((token) => [token.symbol, token.formatted])).toEqual([
      ['WBNB', '27'],
      ['USDT', '1234'],
      ['CAKE', '0'],
    ]);
    expect(progress).toEqual(['portfolio-batch:started', 'portfolio-batch:done']);
  });

  it('rejects an invalid address before any network request', async () => {
    const transport = new FakeTransport(() => jsonResult([]));
    await expect(
      runBalanceSync({ address: 'not-an-address' as Address }, { transport }),
    ).rejects.toBeInstanceOf(FlowError);
    expect(transport.requests).toHaveLength(0);
  });

  it('fails the flow when the transport fails (no fallback)', async () => {
    const transport = new FakeTransport(() => {
      throw new TransportError('mixnet timeout', 'bsc-dataseed.bnbchain.org');
    });
    const statuses: string[] = [];
    await expect(
      runBalanceSync(
        { address: HOLDER },
        { transport, progress: (event) => statuses.push(event.status) },
      ),
    ).rejects.toBeInstanceOf(TransportError);
    expect(statuses).toEqual(['started', 'failed']);
  });
});

describe('agent-quote flow', () => {
  const bscQuoteRpcHandler = (items: RpcRequestItem[]) =>
    items.map((item) => {
      if (item.method === 'eth_blockNumber') {
        return { jsonrpc: '2.0', id: item.id, result: '0x65' };
      }
      if (item.method === 'eth_gasPrice') {
        return { jsonrpc: '2.0', id: item.id, result: '0x2faf080' };
      }
      const call = item.params[0] as { to: string; data: string };
      expect(call.to).toBe(PANCAKE_V2_ROUTER);
      const isUsdtLeg = call.data.toLowerCase().includes(BSC_TOKENS.USDT.address.slice(2));
      const quote = isUsdtLeg
        ? [10n ** 18n, 430n * 10n ** 18n]
        : [10n ** 18n, 318n * 10n ** 18n];
      return { jsonrpc: '2.0', id: item.id, result: amountsOutResult(quote) };
    });

  it('quotes BNB->USDT and BNB->CAKE plus gas price and DeFiLlama BNB/USD over mixnet', async () => {
    const transport = new FakeTransport((url, init) => {
      if (url === DEFILLAMA_BNB_PRICE_URL) {
        return jsonResult({
          coins: {
            'coingecko:binancecoin': {
              price: 612.45,
              timestamp: 1735689600,
            },
          },
        });
      }
      return jsonResult(bscQuoteRpcHandler(parseRpcBatch(init)));
    });

    const result = await runAgentQuote(
      { amountBnb: '1' },
      { transport },
    );

    expect(transport.requests).toHaveLength(2);
    const rpcReq = transport.requests.find((request) => request.url === BSC_MAINNET.rpcUrl);
    const spotReq = transport.requests.find((request) => request.url === DEFILLAMA_BNB_PRICE_URL);
    expect(rpcReq).toBeDefined();
    expect(spotReq).toBeDefined();
    expect(spotReq!.init).toEqual({
      method: 'GET',
      headers: { accept: 'application/json' },
      timeoutMs: 45_000,
    });
    expect(spotReq!.meta).toEqual({
      flowId: 'agent-quote',
      step: 'api:defillama-bnb-usd',
    });

    const items = parseRpcBatch(rpcReq!.init);
    expect(items.map((item) => item.method)).toEqual([
      'eth_blockNumber',
      'eth_gasPrice',
      'eth_call',
      'eth_call',
    ]);
    const firstCall = items[2]!.params[0] as { data: string };
    expect(firstCall.data).toBe(
      encodeFunctionData({
        abi: pancakeRouterAbi,
        functionName: 'getAmountsOut',
        args: [10n ** 18n, [BSC_TOKENS.WBNB.address, BSC_TOKENS.USDT.address]],
      }),
    );

    expect(result).toMatchObject({
      flowId: 'agent-quote',
      route: 'mixnet',
      chainId: 56,
      blockNumber: '101',
      amountBnb: '1',
      gasPriceWei: '50000000',
      gasPriceGwei: '0.05',
      router: PANCAKE_V2_ROUTER,
      spotPriceUsd: {
        source: 'coins.llama.fi',
        priceUsd: 612.45,
        timestamp: 1735689600,
      },
    });
    expect(result.quotes.map((quote) => [quote.pair, quote.amountOutFormatted])).toEqual([
      ['BNB/USDT', '430'],
      ['BNB/CAKE', '318'],
    ]);
    expect(result.quotes[0]!.tokenOut).toMatchObject({
      symbol: 'USDT',
      decimals: 18,
      address: BSC_TOKENS.USDT.address,
    });
  });

  it('omits the DeFiLlama spot price call when includeSpotApi is false', async () => {
    const transport = rpcTransport(bscQuoteRpcHandler);

    const result = await runAgentQuote(
      { amountBnb: '1', includeSpotApi: false },
      { transport },
    );

    expect(transport.requests).toHaveLength(1);
    expect(transport.requests[0]!.url).toBe(BSC_MAINNET.rpcUrl);
    expect(result.spotPriceUsd).toBeUndefined();
    expect(result.quotes[0]!.amountOutFormatted).toBe('430');
  });

  it('fails closed on DeFiLlama HTTP, malformed payload, or transport errors', async () => {
    const makeTransport = (spotHandler: () => ReturnType<typeof jsonResult>) =>
      new FakeTransport((url, init) => {
        if (url === DEFILLAMA_BNB_PRICE_URL) return spotHandler();
        return jsonResult(bscQuoteRpcHandler(parseRpcBatch(init)));
      });

    await expect(
      runAgentQuote(
        { amountBnb: '1' },
        { transport: makeTransport(() => jsonResult({ error: 'unavailable' }, 503)) },
      ),
    ).rejects.toBeInstanceOf(FlowError);

    await expect(
      runAgentQuote(
        { amountBnb: '1' },
        { transport: makeTransport(() => jsonResult('not-json', 200)) },
      ),
    ).rejects.toBeInstanceOf(FlowError);

    await expect(
      runAgentQuote(
        { amountBnb: '1' },
        { transport: makeTransport(() => jsonResult({ coins: {} })) },
      ),
    ).rejects.toBeInstanceOf(FlowError);

    await expect(
      runAgentQuote(
        { amountBnb: '1' },
        {
          transport: makeTransport(() =>
            jsonResult({ coins: { 'coingecko:binancecoin': { price: 0, timestamp: 1735689600 } } }),
          ),
        },
      ),
    ).rejects.toBeInstanceOf(FlowError);

    await expect(
      runAgentQuote(
        { amountBnb: '1' },
        {
          transport: makeTransport(() => {
            throw new TransportError('mixnet timeout', 'coins.llama.fi');
          }),
        },
      ),
    ).rejects.toBeInstanceOf(TransportError);
  });

  it('supports fractional amounts and rejects zero or malformed amounts before any request', async () => {
    const transport = new FakeTransport(() => jsonResult([]));
    for (const amountBnb of ['0', '-1', 'abc', '']) {
      await expect(runAgentQuote({ amountBnb }, { transport })).rejects.toBeInstanceOf(FlowError);
    }
    expect(transport.requests).toHaveLength(0);

    const half = new FakeTransport((url, init) => {
      if (url === DEFILLAMA_BNB_PRICE_URL) {
        return jsonResult({
          coins: { 'coingecko:binancecoin': { price: 430, timestamp: 1735689600 } },
        });
      }
      return jsonResult(
        parseRpcBatch(init).map((item) => {
          if (item.method === 'eth_blockNumber') {
            return { jsonrpc: '2.0', id: item.id, result: '0x1' };
          }
          if (item.method === 'eth_gasPrice') {
            return { jsonrpc: '2.0', id: item.id, result: '0x1' };
          }
          return {
            jsonrpc: '2.0',
            id: item.id,
            result: amountsOutResult([parseEther('0.5'), parseEther('215')]),
          };
        }),
      );
    });
    const result = await runAgentQuote({ amountBnb: '0.5' }, { transport: half });
    expect(result.quotes[0]!.amountInRaw).toBe(parseEther('0.5').toString());
    expect(result.quotes[0]!.amountOutFormatted).toBe(formatUnits(parseEther('215'), 18));
    expect(result.spotPriceUsd?.priceUsd).toBe(430);
  });
});

describe('testnet-transfer flow', () => {
  const enoughBalance = toHex(parseEther('0.1'));
  const value = parseEther('0.00005');
  const gasPrice = 100_000_000n; // 0.1 gwei
  const estimate = 21_000n;
  const gas = 25_200n; // estimate + 20% headroom

  function preflightHandler(
    overrides: Partial<Record<string, unknown>> = {},
  ): (item: RpcRequestItem) => { jsonrpc: string; id: number; result?: unknown; error?: unknown } {
    return (item) => {
      if (item.method in overrides) {
        const valueOverride = overrides[item.method];
        return valueOverride && typeof valueOverride === 'object' && 'error' in valueOverride
          ? { jsonrpc: '2.0', id: item.id, ...(valueOverride as object) }
          : { jsonrpc: '2.0', id: item.id, result: valueOverride };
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
          return { jsonrpc: '2.0', id: item.id, result: enoughBalance };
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
      to: RECIPIENT,
      value,
    });

  function receiptBatch(hash: Hex) {
    return (items: RpcRequestItem[]) =>
      items.map((item) => {
        if (item.method === 'eth_getTransactionReceipt') {
          return {
            jsonrpc: '2.0',
            id: item.id,
            result: {
              transactionHash: hash,
              blockNumber: '0x10',
              status: '0x1',
              gasUsed: toHex(21_000n),
              effectiveGasPrice: toHex(gasPrice),
              from: testAccount.address,
              to: RECIPIENT,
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
              to: RECIPIENT,
              value: toHex(value),
              nonce: '0x7',
            },
          };
        }
        throw new Error(`unexpected receipt method ${item.method}`);
      });
  }

  it('signs locally, broadcasts over the transport and verifies the receipt', async () => {
    const raw = await expectedRaw();
    const hash = keccak256(raw);
    const transport = rpcTransport((items) => {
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

    const progress: string[] = [];
    const result = await runTestnetTransfer(
      { privateKey: TEST_KEY, to: RECIPIENT, amountTbnb: '0.00005' },
      { transport, progress: (event) => progress.push(`${event.step}:${event.status}`) },
    );

    expect(transport.requests).toHaveLength(3);
    expect(transport.requests.map((request) => request.meta.step)).toEqual([
      'batch:preflight',
      'broadcast-raw-transaction',
      'batch:receipt-poll-1',
    ]);
    expect(transport.requests.every((request) => request.url === BSC_TESTNET.rpcUrl)).toBe(true);

    const preflight = parseRpcBatch(transport.requests[0]!.init);
    expect(preflight.map((item) => item.method)).toEqual([
      'eth_chainId',
      'eth_getTransactionCount',
      'eth_gasPrice',
      'eth_estimateGas',
      'eth_getBalance',
    ]);
    expect(preflight[3]!.params[0]).toEqual({
      from: testAccount.address,
      to: RECIPIENT,
      value: toHex(value),
    });

    expect(result).toMatchObject({
      flowId: 'testnet-transfer',
      route: 'mixnet',
      chainId: 97,
      status: 'success',
      transactionHash: hash,
      explorerUrl: `https://testnet.bscscan.com/tx/${hash}`,
      blockNumber: '16',
      from: testAccount.address,
      to: RECIPIENT,
      nonce: 7,
      gasUsed: '21000',
      effectiveGasPriceWei: gasPrice.toString(),
      effectiveGasPriceGwei: '0.1',
      broadcast: 'accepted',
      polls: 1,
      pollErrors: 0,
      value: { raw: value.toString(), formatted: '0.00005', symbol: 'tBNB' },
      fee: { raw: (21_000n * gasPrice).toString(), formatted: '0.0000021', symbol: 'tBNB' },
    });
    expect(progress).toContain('sign:done');
    expect(progress).toContain('receipt-poll:done');
  });

  it('previews exact transfer costs and cancels without signing or broadcasting', async () => {
    for (const to of [RECIPIENT, testAccount.address]) {
      const transport = rpcTransport(items => items.map(preflightHandler()));
      const stages: string[] = [];
      let reviewed = false;
      await expect(runTestnetTransfer({
        privateKey: TEST_KEY, to, confirm: async review => {
          reviewed = true;
          expect(review).toEqual({
            from: testAccount.address, to, amount: '0.00005', balance: '0.1', nonce: 7,
            maxFee: '0.00000252', minimumRemaining: to === RECIPIENT ? '0.09994748' : '0.09999748',
          });
          return false;
        },
      }, { transport, progress: e => stages.push(e.step) })).rejects.toThrow(/cancelled/);
      expect(reviewed).toBe(true);
      expect(stages).not.toContain('sign');
      expect(transport.requests).toHaveLength(1);
    }
  });

  it('refuses to sign when the RPC chain id is not BSC testnet', async () => {
    const transport = rpcTransport((items) =>
      items.map((item) => preflightHandler({ eth_chainId: '0x1' })(item)),
    );
    await expect(
      runTestnetTransfer({ privateKey: TEST_KEY, to: RECIPIENT }, { transport }),
    ).rejects.toThrow(/does not match BSC testnet \(97\)/);
    expect(transport.requests).toHaveLength(1);
  });

  it('refuses to sign when testnet balance cannot cover value plus gas', async () => {
    const transport = rpcTransport((items) =>
      items.map((item) => preflightHandler({ eth_getBalance: '0x1' })(item)),
    );
    await expect(
      runTestnetTransfer({ privateKey: TEST_KEY, to: RECIPIENT }, { transport }),
    ).rejects.toThrow(/Insufficient testnet balance/);
    expect(transport.requests).toHaveLength(1);
  });

  it('reconciles a timed-out broadcast by local hash without rebroadcasting', async () => {
    const raw = await expectedRaw();
    const hash = keccak256(raw);
    let broadcasts = 0;
    const transport = new FakeTransport((_url, init, meta) => {
      const items = parseRpcBatch(init);
      const step = items[0]?.method;
      if (step === 'eth_getTransactionReceipt' || step === 'eth_getTransactionByHash') {
        return jsonResult(receiptBatch(hash)(items));
      }
      if (step === 'eth_sendRawTransaction') {
        broadcasts += 1;
        throw new TransportError('mixnet request timed out', 'data-seed-prebsc-2-s1.bnbchain.org');
      }
      expect(meta.step).toBe('batch:preflight');
      return jsonResult(items.map((item) => preflightHandler()(item)));
    });

    const events: string[] = [];
    const result = await runTestnetTransfer(
      { privateKey: TEST_KEY, to: RECIPIENT, amountTbnb: '0.00005' },
      {
        transport,
        progress: (event) =>
          events.push(`${event.step}:${event.status}${event.message ? `:${event.message}` : ''}`),
      },
    );

    expect(broadcasts).toBe(1);
    expect(result.broadcast).toBe('ambiguous-timeout-reconciled');
    expect(result.transactionHash).toBe(hash);
    expect(result.status).toBe('success');
    expect(events.some((event) => event.includes('no automatic rebroadcast'))).toBe(true);
  });

  it('treats an already-known broadcast as reconciled and keeps polling', async () => {
    const raw = await expectedRaw();
    const hash = keccak256(raw);
    const transport = rpcTransport((items) => {
      const step = items[0]?.method;
      if (step === 'eth_getTransactionReceipt' || step === 'eth_getTransactionByHash') {
        return receiptBatch(hash)(items);
      }
      if (step === 'eth_sendRawTransaction') {
        return [
          {
            jsonrpc: '2.0',
            id: items[0]!.id,
            error: { code: -32000, message: 'already known' },
          },
        ];
      }
      return items.map((item) => preflightHandler()(item));
    });

    const result = await runTestnetTransfer(
      { privateKey: TEST_KEY, to: RECIPIENT, amountTbnb: '0.00005' },
      { transport },
    );
    expect(result.broadcast).toBe('already_known');
    expect(result.status).toBe('success');
  });

  it('fails with the local tx hash when the receipt does not appear before the budget', async () => {
    const raw = await expectedRaw();
    const hash = keccak256(raw);
    const transport = rpcTransport((items) => {
      const step = items[0]?.method;
      if (step === 'eth_getTransactionReceipt' || step === 'eth_getTransactionByHash') {
        return items.map((item) => ({ jsonrpc: '2.0', id: item.id, result: null }));
      }
      if (step === 'eth_sendRawTransaction') {
        return [{ jsonrpc: '2.0', id: items[0]!.id, result: hash }];
      }
      return items.map((item) => preflightHandler()(item));
    });

    await expect(
      runTestnetTransfer(
        {
          privateKey: TEST_KEY,
          to: RECIPIENT,
          amountTbnb: '0.00005',
          receiptTimeoutMs: 60,
          pollIntervalMs: 10,
        },
        { transport },
      ),
    ).rejects.toThrow(new RegExp(`Timed out after 60ms waiting for receipt of ${hash}`));
  });

  it('throws when the receipt reports a reverted transaction, with an explorer link', async () => {
    const raw = await expectedRaw();
    const hash = keccak256(raw);
    const transport = rpcTransport((items) => {
      const step = items[0]?.method;
      if (step === 'eth_getTransactionReceipt' || step === 'eth_getTransactionByHash') {
        return items.map((item) => {
          if (item.method === 'eth_getTransactionReceipt') {
            return {
              jsonrpc: '2.0',
              id: item.id,
              result: {
                transactionHash: hash,
                blockNumber: '0x10',
                status: '0x0',
                gasUsed: '0x5208',
                effectiveGasPrice: toHex(gasPrice),
                from: testAccount.address,
                to: RECIPIENT,
              },
            };
          }
          return { jsonrpc: '2.0', id: item.id, result: null };
        });
      }
      if (step === 'eth_sendRawTransaction') {
        return [{ jsonrpc: '2.0', id: items[0]!.id, result: hash }];
      }
      return items.map((item) => preflightHandler()(item));
    });

    await expect(
      runTestnetTransfer(
        { privateKey: TEST_KEY, to: RECIPIENT, amountTbnb: '0.00005' },
        { transport },
      ),
    ).rejects.toThrow(new RegExp(`reverted[\\s\\S]*testnet\\.bscscan\\.com/tx/${hash}`));
  });

  it('validates inputs before any network call', async () => {
    const transport = new FakeTransport(() => jsonResult([]));
    await expect(
      runTestnetTransfer({ privateKey: '0x1234' as Hex, to: RECIPIENT }, { transport }),
    ).rejects.toBeInstanceOf(FlowError);
    await expect(
      runTestnetTransfer({ privateKey: TEST_KEY, to: 'bad' as Address }, { transport }),
    ).rejects.toBeInstanceOf(FlowError);
    await expect(
      runTestnetTransfer({ privateKey: TEST_KEY, amountTbnb: '0' }, { transport }),
    ).rejects.toBeInstanceOf(FlowError);
    expect(transport.requests).toHaveLength(0);
  });
});
