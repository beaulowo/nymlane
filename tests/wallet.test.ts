import { describe, expect, it } from 'vitest';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { runTestnetBalance } from '../src/bnb/flows/testnet-balance.js';
import { seal, unseal } from '../src/browser/vault.js';
import { rpcTransport } from './helpers/fake-transport.js';

describe('test wallet', () => {
  const key = generatePrivateKey();
  const password = 'temporary test password';
  const { address } = privateKeyToAccount(key);

  it('round trips randomized backups without including plaintext', async () => {
    const file = await seal(key, password);
    expect(file).not.toContain(key.slice(2));
    expect(await seal(key, password)).not.toBe(file);
    expect(await unseal(file, password)).toBe(key);
  });

  it('rejects incorrect passwords, tampered ciphertext and short passwords', async () => {
    await expect(seal(key, 'short')).rejects.toThrow(/12/);
    const file = await seal(key, password);
    await expect(unseal(file, 'wrong password')).rejects.toThrow(/backup/);
    const parsed = JSON.parse(file);
    parsed.data = '0x' + '00'.repeat(48);
    await expect(unseal(JSON.stringify(parsed), password)).rejects.toThrow(/backup/);
  });

  it.each([97, 56])('checks chain %i before displaying tBNB', async chain => {
    const transport = rpcTransport(items => items.map(({ id }, i) => ({
      id, jsonrpc: '2.0', result: ['0x' + chain.toString(16), '0x10', '0xde0b6b3a7640000'][i],
    })));
    const result = runTestnetBalance(address, { transport });
    if (chain === 97) await expect(result).resolves.toMatchObject({ blockNumber: '16', native: { formatted: '1' } });
    else await expect(result).rejects.toThrow(/Unexpected network/);
    expect(transport.requests).toHaveLength(1);
    expect(transport.requests[0]?.url).toContain('prebsc');
  });
});
