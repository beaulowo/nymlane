import { randomBytes } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { KeyConfig, type KeyConfigWithPrivate } from 'ohttp-ts';
import { FAST_KEY_ID, FAST_SUITE, base64ToBytes, bytesToBase64 } from './protocol.js';

export interface GatewayKey {
  keyConfig: KeyConfigWithPrivate;
  /** base64 KeyConfig to pin in clients. Public. */
  publicConfig: string;
}

/**
 * Loads the gateway's 32-byte HPKE seed from `keyFile`, creating it (mode 0600) when absent,
 * and writes the public config next to it as `<keyFile>.public`. Without a path the key is
 * ephemeral and lives only in memory.
 */
export async function loadOrCreateGatewayKey(keyFile?: string): Promise<GatewayKey> {
  let seed: Uint8Array;
  if (!keyFile) {
    seed = randomBytes(32);
  } else {
    try {
      seed = base64ToBytes(await readFile(keyFile, 'utf8'));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      seed = randomBytes(32);
      await writeFile(keyFile, bytesToBase64(seed) + '\n', { mode: 0o600, flag: 'wx' });
    }
    if (seed.length !== 32) throw new Error('KEY_FILE does not hold a 32-byte key.');
  }
  const keyConfig = await KeyConfig.derive(FAST_SUITE, new Uint8Array(seed), FAST_KEY_ID);
  const publicConfig = bytesToBase64(KeyConfig.serialize(keyConfig));
  if (keyFile) await writeFile(`${keyFile}.public`, publicConfig + '\n');
  return { keyConfig, publicConfig };
}
