import { MAX_OHTTP_REQUEST_BYTES, MAX_OHTTP_RESPONSE_BYTES, OHTTP_REQ, OHTTP_RES, assertEndpoint } from './protocol.js';

export interface RelayOptions {
  /** Full gateway URL, including /ohttp. Fixed at startup; clients cannot choose a target. */
  gatewayUrl: string;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
}

const CORS = {
  'access-control-allow-origin': '*',
  'access-control-allow-methods': 'POST',
  'access-control-allow-headers': 'content-type',
  'access-control-max-age': '600',
};

/**
 * Opaque RFC 9458 relay. It forwards only the encapsulated body and its content type to one
 * fixed gateway, so client IP, cookies and other headers never reach it.
 */
export function createRelayHandler(options: RelayOptions): (request: Request) => Promise<Response> {
  const gateway = assertEndpoint(options.gatewayUrl).href;
  const fetchImpl = options.fetchImpl ?? fetch;
  const timeoutMs = options.timeoutMs ?? 60_000;

  return async (request) => {
    if (new URL(request.url).pathname !== '/ohttp') return plain(404);
    if (request.method === 'OPTIONS') return plain(204);
    if (request.method !== 'POST') return plain(405);
    if (request.headers.get('content-type') !== OHTTP_REQ) return plain(415);
    const body = await request.arrayBuffer();
    if (body.byteLength === 0 || body.byteLength > MAX_OHTTP_REQUEST_BYTES) return plain(413);

    let upstream: Response;
    try {
      upstream = await fetchImpl(gateway, {
        method: 'POST',
        headers: { 'content-type': OHTTP_REQ },
        body,
        redirect: 'error',
        credentials: 'omit',
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch {
      return plain(502);
    }
    if (upstream.status !== 200 || upstream.headers.get('content-type') !== OHTTP_RES) {
      await upstream.body?.cancel().catch(() => {});
      return plain(upstream.status === 503 ? 503 : 502);
    }
    const out = await upstream.arrayBuffer();
    if (out.byteLength > MAX_OHTTP_RESPONSE_BYTES) return plain(502);
    return new Response(out, { status: 200, headers: { ...CORS, 'content-type': OHTTP_RES, 'cache-control': 'no-store' } });
  };
}

function plain(status: number): Response {
  return new Response(null, { status, headers: { ...CORS, 'cache-control': 'no-store' } });
}
