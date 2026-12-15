import { TransportError } from './errors.js';
import type {
  EgressEvent,
  HttpResult,
  Transport,
  TransportRequestInit,
  TransportRequestMeta,
} from './types.js';
import { hostOf, parseHttpsUrl } from './url.js';

// Captured before any guard is installed. Exported only through this benchmark-only
// transport, which the shielded runtime never constructs or exposes to flows.
const nativeFetch = globalThis.fetch.bind(globalThis);

export interface DirectTransportOptions {
  defaultTimeoutMs?: number;
  onEgress?: (event: EgressEvent) => void;
}

/**
 * Clearnet baseline used exclusively by the routing-report benchmark in its `baseline`
 * phase. It exists to compute "without the mixnet" latency and source-IP comparisons.
 */
export class DirectTransport implements Transport {
  readonly route = 'clearnet' as const;
  private readonly defaultTimeoutMs: number;
  private readonly onEgress?: (event: EgressEvent) => void;

  constructor(options: DirectTransportOptions = {}) {
    this.defaultTimeoutMs = options.defaultTimeoutMs ?? 30_000;
    this.onEgress = options.onEgress;
  }

  async request(
    rawUrl: string,
    init: TransportRequestInit,
    meta: TransportRequestMeta,
  ): Promise<HttpResult> {
    const url = parseHttpsUrl(rawUrl);
    const timeoutMs = init.timeoutMs ?? this.defaultTimeoutMs;
    const startedAt = new Date().toISOString();
    const t0 = performance.now();

    try {
      const response = await nativeFetch(url.href, {
        method: init.method,
        headers: init.headers,
        body: init.body,
        signal: AbortSignal.timeout(timeoutMs),
      });
      const bodyText = await response.text();
      const durationMs = Math.round(performance.now() - t0);
      this.emit({
        flowId: meta.flowId,
        step: meta.step,
        route: 'clearnet',
        method: init.method,
        url: url.href,
        host: hostOf(url),
        startedAt,
        durationMs,
        status: response.status,
        ok: response.ok,
        rpcMethods: meta.rpcMethods,
      });
      return {
        status: response.status,
        statusText: response.statusText,
        headers: response.headers,
        bodyText,
      };
    } catch (error) {
      const durationMs = Math.round(performance.now() - t0);
      const message = error instanceof Error ? error.message : String(error);
      this.emit({
        flowId: meta.flowId,
        step: meta.step,
        route: 'clearnet',
        method: init.method,
        url: url.href,
        host: hostOf(url),
        startedAt,
        durationMs,
        status: null,
        ok: false,
        rpcMethods: meta.rpcMethods,
        error: message,
      });
      throw new TransportError(`Direct request failed (${url.host}): ${message}`, url.host, {
        cause: error,
      });
    }
  }

  private emit(event: EgressEvent): void {
    try {
      this.onEgress?.(event);
    } catch {
      // Observability must never change routing behaviour.
    }
  }
}
