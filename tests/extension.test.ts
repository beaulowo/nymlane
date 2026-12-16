import { describe, expect, it } from 'vitest';
import { stringToHex, zeroAddress } from 'viem';
import { signingText, transferRequest } from '../src/browser/extension/requests.js';
import { dashboardCsp } from '../src/browser/policy.js';

const account = '0x0000000000000000000000000000000000000001';
const tx = { from: account, to: account, value: '0x1', chainId: '0x61' };

describe('testnet extension approval inputs', () => {
  it('shows the exact UTF-8 text for the connected address', () => {
    const message = 'Nymlane\n테스트 지갑';
    expect(signingText([stringToHex(message), account], account)).toBe(message);
  });
  it.each([
    [stringToHex('test'), zeroAddress], ['0xffff', account], ['0x0', account],
    [stringToHex('left\u202eright'), account], [stringToHex('a'.repeat(513)), account],
  ])('rejects unverifiable message #%#', (data, from) => {
    expect(() => signingText([data, from], account)).toThrow();
  });
  it('converts wei without a floating point round trip', () => {
    expect(transferRequest([tx], account)).toEqual({ to: account, amountTbnb: '0.000000000000000001' });
  });
  it.each([{ from: zeroAddress }, { to: zeroAddress }, { chainId: '0x38' }, { value: '0x0' },
    { value: '-1' }, { data: '0xdeadbeef' }, { gas: '0x1' }, { nonce: '0x0' }])(
    'rejects unsupported transaction #%#', change => {
      expect(() => transferRequest([{ ...tx, ...change }], account)).toThrow();
    });
  it('only permits the network document to be framed by the same origin', () => {
    expect(dashboardCsp('route')).toContain("frame-ancestors 'self'");
    expect(dashboardCsp('wallet')).toContain("frame-ancestors 'none'");
    expect(dashboardCsp('wallet')).toContain("frame-src 'self'");
    expect(dashboardCsp()).toContain("frame-src 'none'");
  });
});
