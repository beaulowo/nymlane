import { AEAD_AES_128_GCM, CipherSuite, KDF_HKDF_SHA256, KEM_DHKEM_X25519_HKDF_SHA256 } from 'hpke';

/** RFC 9458 suite shared by client and gateway. X25519 + AES-128-GCM run on WebCrypto in Node and Chrome. */
export const FAST_SUITE = new CipherSuite(KEM_DHKEM_X25519_HKDF_SHA256, KDF_HKDF_SHA256, AEAD_AES_128_GCM);
export const FAST_KEY_ID = 1;

/** The inner (encrypted) request target. Only the gateway sees it; the host is a fixed label. */
export const FAST_INNER_URL = 'https://gateway.nymlane/balance';
export const OHTTP_REQ = 'message/ohttp-req';
export const OHTTP_RES = 'message/ohttp-res';

// A padded balance request is ~1.1 KiB and a response well under 2 KiB.
export const MAX_OHTTP_REQUEST_BYTES = 8 * 1024;
export const MAX_OHTTP_RESPONSE_BYTES = 16 * 1024;

const LOOPBACK = new Set(['localhost', '127.0.0.1', '[::1]']);

/** https everywhere; plain http only on loopback so local tests can run without TLS. */
export function assertEndpoint(raw: string): URL {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new Error('Invalid endpoint URL.');
  }
  if (url.username || url.password || url.search || url.hash || url.pathname !== '/ohttp') throw new Error('Use /ohttp without credentials, query or fragment.');
  if (url.protocol === 'https:') return url;
  if (url.protocol === 'http:' && LOOPBACK.has(url.hostname)) return url;
  throw new Error('Endpoint must use https (http is allowed on loopback only).');
}

export function bytesToBase64(bytes: Uint8Array): string {
  let s = '';
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s);
}

export function base64ToBytes(text: string): Uint8Array<ArrayBuffer> {
  const s = atob(text.trim());
  const out = new Uint8Array(s.length);
  for (let i = 0; i < s.length; i++) out[i] = s.charCodeAt(i);
  return out;
}
