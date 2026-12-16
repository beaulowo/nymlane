import { KeyConfig } from 'ohttp-ts';
import { readFileSync } from 'node:fs';
import { relayEndpoint } from '../src/fast-config.js';

const relay = process.env.NYMLANE_RELAY_URL;
const file = process.env.NYMLANE_PUBLIC_CONFIG;
if (!!relay !== !!file) throw new Error('Set both NYMLANE_RELAY_URL and NYMLANE_PUBLIC_CONFIG.');
export const fast = relay && file ? {
  relay: relayEndpoint(relay).href,
  publicConfig: readFileSync(file, 'utf8').trim(),
} : null;
if (fast && !/^[a-zA-Z0-9+/]+={0,2}$/.test(fast.publicConfig)) throw new Error('Expected a base64 gateway public configuration.');
export const walletDefine = { NYMLANE_FAST: JSON.stringify(fast) };

if (fast) {
  const bytes = Buffer.from(fast.publicConfig, 'base64');
  if (!bytes.equals(KeyConfig.serialize(KeyConfig.parse(bytes)))) throw new Error('Invalid gateway public config.');
}
