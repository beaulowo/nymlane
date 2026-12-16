/// <reference lib="dom" />
import { afterEach, describe, expect, it, vi } from 'vitest';
import { walletRoute } from '../src/browser/wallet-route.js';

const create = vi.hoisted(() => vi.fn());
vi.mock('../src/browser/connection.js', () => ({ privateRoute: create }));

function start(delay: number, spareFails = false) {
  vi.useFakeTimers();
  const primary = {
    reset: vi.fn(),
    connect: vi.fn(async () => ({
      getTestnetBalance: () => new Promise(resolve => setTimeout(() => resolve('first'), delay)),
    })),
  };
  const read = vi.fn(async () => 'second');
  const spare = {
    reset: vi.fn(),
    connect: vi.fn(async () => {
      if (spareFails) throw new Error('No route');
      return { getTestnetBalance: read };
    }),
  };
  create.mockReturnValueOnce(primary).mockReturnValueOnce(spare);
  return { route: walletRoute(() => {}, []), primary, spare, read };
}

const address = '0x1111111111111111111111111111111111111111';
afterEach(() => {
  vi.useRealTimers();
  create.mockReset();
});

describe('first balance recovery', () => {
  it('opens no spare for a normal read', async () => {
    const { route } = start(7_000);
    const result = (await route.connect()).getTestnetBalance(address);
    await vi.advanceTimersByTimeAsync(19_000);
    expect(await result).toBe('first');
    expect(create).toHaveBeenCalledTimes(1);
  });

  it('discards an unused spare without disclosing the address', async () => {
    const { route, spare, read } = start(11_000);
    const result = (await route.connect()).getTestnetBalance(address);
    await vi.advanceTimersByTimeAsync(15_000);
    expect(await result).toBe('first');
    expect(spare.reset).toHaveBeenCalledOnce();
    expect(read).not.toHaveBeenCalled();
  });

  it('reuses a ready spare only when the caller retries after a timeout', async () => {
    const { route, primary, read } = start(18_000);
    const result = (await route.connect()).getTestnetBalance(address);
    const timedOut = expect(result).rejects.toThrow(/timed out/);
    await vi.advanceTimersByTimeAsync(14_000);
    await timedOut;
    expect(read).not.toHaveBeenCalled();
    route.reset();
    expect(primary.reset).toHaveBeenCalledOnce();
    expect(await (await route.connect()).getTestnetBalance(address)).toBe('second');
    expect(read).toHaveBeenCalledExactlyOnceWith(address);
    expect(create).toHaveBeenCalledTimes(2);
  });

  it('keeps waiting for the original read if the spare fails', async () => {
    const { route, read } = start(16_000, true);
    const result = (await route.connect()).getTestnetBalance(address);
    await vi.advanceTimersByTimeAsync(16_000);
    expect(await result).toBe('first');
    expect(read).not.toHaveBeenCalled();
  });
});

describe('transfer route recovery', () => {
  const review = { from: address, to: address, amount: '0.01', balance: '1', maxFee: '0.0001', nonce: 0, minimumRemaining: '0.98' };
  function routes(first: (t: { confirm: (r: typeof review) => Promise<boolean> }) => Promise<unknown>) {
    const second = vi.fn(async (t: { confirm: (r: typeof review) => Promise<boolean> }) => { await t.confirm(review); return 'sent'; });
    const a = { reset: vi.fn(), connect: vi.fn(async () => ({ sendTestnet: vi.fn(first) })) };
    const b = { reset: vi.fn(), connect: vi.fn(async () => ({ sendTestnet: second })) };
    create.mockReturnValueOnce(a).mockReturnValueOnce(b);
    return { route: walletRoute(() => {}, []), a, second };
  }
  const transfer = (confirm = vi.fn(async () => true)) =>
    ({ privateKey: '0x' + '1'.repeat(64), to: address, amountTbnb: '0.01', confirm } as never);

  it('opens a new route once when the old one drops before the review', async () => {
    const { route, a, second } = routes(async () => { throw new Error('Mixnet request failed'); });
    const confirm = vi.fn(async () => true);
    expect(await (await route.connect()).sendTestnet(transfer(confirm))).toBe('sent');
    expect(a.reset).toHaveBeenCalledOnce();
    expect(second).toHaveBeenCalledOnce();
    expect(confirm).toHaveBeenCalledOnce();
  });

  it('never retries after the user saw the review', async () => {
    const { route, second } = routes(async t => { await t.confirm(review); throw new Error('Mixnet request failed'); });
    await expect((await route.connect()).sendTestnet(transfer())).rejects.toThrow(/Mixnet/);
    expect(second).not.toHaveBeenCalled();
  });

  it('does not retry errors that are not route failures', async () => {
    const { route, second } = routes(async () => { throw new Error('Insufficient testnet balance'); });
    await expect((await route.connect()).sendTestnet(transfer())).rejects.toThrow(/Insufficient/);
    expect(second).not.toHaveBeenCalled();
  });
});
