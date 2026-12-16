import { getAddress, isAddress, type Address } from 'viem';
import { OHTTPServer, type KeyConfigWithPrivate } from 'ohttp-ts';
import { BSC_TESTNET } from '../bnb/chains.js';
import { runTestnetBalance } from '../bnb/flows/testnet-balance.js';
import type { HttpResult, Transport } from '../core/types.js';
import { FAST_INNER_URL, MAX_OHTTP_REQUEST_BYTES, OHTTP_REQ } from './protocol.js';

export type BalanceReader = (address: Address) => ReturnType<typeof runTestnetBalance>;

export interface GatewayOptions {
  keyConfig: KeyConfigWithPrivate;
  readBalance: BalanceReader;
  /** Requests are refused (503, before decryption) until the tunnel is warm. */
  isReady?: () => boolean;
  maxInFlight?: number;
}

const INNER_PATH = new URL(FAST_INNER_URL).pathname;
const MAX_INNER_BODY = 256;
const ALLOWED_RPC = new Set(['eth_chainId', 'eth_blockNumber', 'eth_getBalance']);
const RPC_TIMEOUT_MS = 20_000;

/**
 * Wraps the mixnet transport so the gateway can only make read-only testnet RPC calls,
 * each bounded in time. Anything else is refused before it leaves the process.
 */
export function readOnlyTestnetTransport(inner: Transport): Transport {
  return {
    route: inner.route,
    request(url, init, meta): Promise<HttpResult> {
      if (url !== BSC_TESTNET.rpcUrl) return Promise.reject(new Error('Gateway may only reach the testnet RPC.'));
      const methods = meta.rpcMethods ?? [];
      if (init.method !== 'POST' || methods.length === 0 || methods.some((m) => !ALLOWED_RPC.has(m))) {
        return Promise.reject(new Error('Gateway allows read-only balance calls only.'));
      }
      // Check the bytes being sent as well as the self-reported method list.
      let payload: unknown;
      try { payload = JSON.parse(init.body ?? ''); } catch { payload = null; }
      if (!Array.isArray(payload) || payload.length !== methods.length ||
          payload.some((call, i) => call?.method !== methods[i])) {
        return Promise.reject(new Error('Invalid read-only RPC body.'));
      }
      return inner.request(url, { ...init, timeoutMs: Math.min(init.timeoutMs ?? RPC_TIMEOUT_MS, RPC_TIMEOUT_MS) }, meta);
    },
  };
}

/** RFC 9458 gateway for one resource: POST /balance {address} -> runTestnetBalance result. */
export function createGatewayHandler(options: GatewayOptions): (request: Request) => Promise<Response> {
  const server = new OHTTPServer([options.keyConfig]);
  const maxInFlight = options.maxInFlight ?? 4;
  let inFlight = 0;

  return async (request) => {
    if (new URL(request.url).pathname !== '/ohttp') return plain(404);
    if (request.method !== 'POST') return plain(405);
    if (request.headers.get('content-type') !== OHTTP_REQ) return plain(415);
    if (Number(request.headers.get('content-length') ?? 0) > MAX_OHTTP_REQUEST_BYTES) return plain(413);
    if (options.isReady && !options.isReady()) return plain(503);

    let decapsulated;
    try {
      decapsulated = await server.decapsulateRequest(request);
    } catch {
      return plain(400);
    }
    const { request: inner, context } = decapsulated;
    const reply = (status: number, body: unknown) =>
      context.encapsulateResponse(
        new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } }),
      );

    if (inner.method !== 'POST' || new URL(inner.url).pathname !== INNER_PATH) return reply(404, { error: 'Unknown resource.' });
    const text = await inner.text();
    if (text.length > MAX_INNER_BODY) return reply(413, { error: 'Request too large.' });
    let address: unknown;
    try {
      address = (JSON.parse(text) as { address?: unknown }).address;
    } catch {
      return reply(400, { error: 'Invalid request.' });
    }
    if (typeof address !== 'string' || !isAddress(address, { strict: false })) {
      return reply(400, { error: 'Check the testnet address.' });
    }
    if (inFlight >= maxInFlight) return reply(503, { error: 'Gateway busy. Try again.' });

    inFlight++;
    try {
      return await reply(200, await options.readBalance(getAddress(address)));
    } catch {
      // Never echo upstream detail: it can carry hosts or request fragments.
      return reply(502, { error: 'Balance unavailable through the mixnet. Try again.' });
    } finally {
      inFlight--;
    }
  };
}

function plain(status: number): Response {
  return new Response(null, { status, headers: { 'cache-control': 'no-store' } });
}
