import { bytesToHex, hexToBytes, type Hex } from 'viem';

async function derive(password: string, salt: Uint8Array<ArrayBuffer>) {
  if (password.length < 12) throw new Error('Use at least 12 characters.');
  const secret = await crypto.subtle.importKey('raw', new TextEncoder().encode(password), 'PBKDF2', false, ['deriveKey']);
  return crypto.subtle.deriveKey(
    { name: 'PBKDF2', salt, iterations: 600_000, hash: 'SHA-256' }, secret,
    { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt'],
  );
}

export async function seal(key: Hex, password: string) {
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const encrypted = await crypto.subtle.encrypt(
    { name: 'AES-GCM', iv }, await derive(password, salt), new Uint8Array(hexToBytes(key)),
  );
  return JSON.stringify({ version: 'nymlane-testnet-v1', salt: bytesToHex(salt), iv: bytesToHex(iv), data: bytesToHex(new Uint8Array(encrypted)) });
}

export async function unseal(file: string, password: string): Promise<Hex> {
  try {
    const { version, salt, iv, data } = JSON.parse(file);
    if (version !== 'nymlane-testnet-v1' || !/^0x[\da-f]{32}$/.test(salt) ||
        !/^0x[\da-f]{24}$/.test(iv) || !/^0x[\da-f]{96}$/.test(data)) throw new Error();
    const bytes = await crypto.subtle.decrypt(
      { name: 'AES-GCM', iv: new Uint8Array(hexToBytes(iv)) },
      await derive(password, new Uint8Array(hexToBytes(salt))), new Uint8Array(hexToBytes(data)),
    );
    return bytesToHex(new Uint8Array(bytes));
  } catch {
    throw new Error('Check your Nymlane testnet backup and password.');
  }
}
