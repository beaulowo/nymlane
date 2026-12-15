import type {
  EgressEvent,
  HttpResult,
  Route,
  Transport,
  TransportRequestInit,
  TransportRequestMeta,
} from '../../src/core/types.js';

export interface RecordedRequest {
  url: string;
  init: TransportRequestInit;
  meta: TransportRequestMeta;
}

export type FakeHandler = (
  url: string,
  init: TransportRequestInit,
  meta: TransportRequestMeta,
) => Promise<HttpResult> | HttpResult;

export class FakeTransport implements Transport {
  readonly route: Route = 'mixnet';
  readonly requests: RecordedRequest[] = [];

  constructor(private readonly handler: FakeHandler) {}

  async request(
    url: string,
    init: TransportRequestInit,
    meta: TransportRequestMeta,
  ): Promise<HttpResult> {
    this.requests.push({ url, init, meta });
    return this.handler(url, init, meta);
  }

  egressEvents(): EgressEvent[] {
    return [];
  }
}

export function jsonResult(body: unknown, status = 200): HttpResult {
  return {
    status,
    statusText: status === 200 ? 'OK' : 'Error',
    headers: new Headers({ 'content-type': 'application/json' }),
    bodyText: typeof body === 'string' ? body : JSON.stringify(body),
  };
}

export interface RpcRequestItem {
  jsonrpc: string;
  id: number;
  method: string;
  params: unknown[];
}

export function parseRpcBatch(init: TransportRequestInit): RpcRequestItem[] {
  const parsed = JSON.parse(init.body ?? 'null') as RpcRequestItem | RpcRequestItem[];
  return Array.isArray(parsed) ? parsed : [parsed];
}

/**
 * Builds a transport that answers each JSON-RPC method by name. The handler receives the
 * decoded request items so tests can assert params and craft per-call responses.
 */
export function rpcTransport(
  resolver: (items: RpcRequestItem[], meta: TransportRequestMeta) => unknown[] | Promise<unknown[]>,
): FakeTransport {
  return new FakeTransport(async (_url, init, meta) => {
    const items = parseRpcBatch(init);
    const results = await resolver(items, meta);
    return jsonResult(results);
  });
}
