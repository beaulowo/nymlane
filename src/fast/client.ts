import { formatEther, getAddress, isAddress } from 'viem';
import { KeyConfig, OHTTPClient } from 'ohttp-ts';
import type { runTestnetBalance } from '../bnb/flows/testnet-balance.js';
import { FAST_INNER_URL, FAST_SUITE, OHTTP_RES, assertEndpoint, base64ToBytes } from './protocol.js';

export type FastBalance = Awaited<ReturnType<typeof runTestnetBalance>>;

const TIMEOUT_MS = 10_000;

/**
 * Reads a BSC testnet balance through an Oblivious HTTP relay. The relay sees the caller's
 * IP but only ciphertext; the gateway decrypts the address but sees only the relay.
 * `publicConfig` is the gateway's pinned base64 KeyConfig (RFC 9458 section 3).
 */
export async function readFastBalance(
  address: `0x${string}`,
  relayUrl: string,
  publicConfig: string,
): Promise<FastBalance> {
  if (!isAddress(address, { strict: false })) throw new Error('Check the testnet address.');
  const relay = assertEndpoint(relayUrl);
  const config = KeyConfig.parse(base64ToBytes(publicConfig));
  const client = new OHTTPClient(FAST_SUITE, config);

  const inner = new Request(FAST_INNER_URL, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ address: getAddress(address) }),
  });
  const { init, context } = await client.encapsulateRequest(inner);
  const response = await fetch(relay.href, {
    ...init,
    credentials: 'omit',
    redirect: 'error',
    referrerPolicy: 'no-referrer',
    cache: 'no-store',
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  if (response.status !== 200 || response.headers.get('content-type') !== OHTTP_RES) {
    throw new Error(`Relay returned HTTP ${response.status}.`);
  }

  const decrypted = await context.decapsulateResponse(response);
  const body = (await decrypted.json()) as Partial<FastBalance> & { error?: string };
  if (decrypted.status !== 200) throw new Error(body.error ?? `Gateway returned HTTP ${decrypted.status}.`);
  if (
    body.chainId !== 97 ||
    typeof body.address !== 'string' ||
    body.address.toLowerCase() !== address.toLowerCase() ||
    typeof body.blockNumber !== 'string' || !/^[1-9]\d{0,19}$/.test(body.blockNumber) ||
    body.native?.symbol !== 'tBNB' ||
    typeof body.native.raw !== 'string' ||
    !/^\d{1,78}$/.test(body.native.raw) ||
    body.native.formatted !== formatEther(BigInt(body.native.raw))
  ) {
    throw new Error('Gateway returned an unexpected balance.');
  }
  return body as FastBalance;
}
