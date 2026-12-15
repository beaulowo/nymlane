import {
  disconnectMixTunnel,
  getTunnelState,
  mixFetch,
  setupMixTunnel,
  type SetupMixTunnelOpts,
} from '@nymproject/mix-fetch';
import { FlowError, TransportError } from './errors.js';
import type {
  EgressEvent,
  HttpResult,
  Transport,
  TransportRequestInit,
  TransportRequestMeta,
} from './types.js';
import { hostOf, parseHttpsUrl } from './url.js';

export interface MixTransportOptions {
  setup?: SetupMixTunnelOpts;
  defaultTimeoutMs?: number;
  onEgress?: (event: EgressEvent) => void;
}

export interface TunnelSnapshot {
  setupMs: number | null;
  state: string | null;
}

/**
 * The only transport available to Nymlane flows. There is deliberately no fallback path:
 * failures propagate as TransportError and the caller decides how to surface them.
 */
export class MixTransport implements Transport {
  readonly route = 'mixnet' as const;
  private started = false;
  private closed = false;
  private setupMs: number | null = null;
  private tunnelState: string | null = null;
  private readonly setupOptions: SetupMixTunnelOpts;
  private readonly defaultTimeoutMs: number;
  private readonly onEgress?: (event: EgressEvent) => void;

  constructor(options: MixTransportOptions = {}) {
    this.setupOptions = options.setup ?? {};
    this.defaultTimeoutMs = options.defaultTimeoutMs ?? 60_000;
    this.onEgress = options.onEgress;
  }

  async start(): Promise<void> {
    if (this.started) return;
    if (this.closed) throw new FlowError('MixTransport cannot restart after close');
    const t0 = performance.now();
    await setupMixTunnel({ connectTimeoutMs: 90_000, ...this.setupOptions });
    this.setupMs = Math.round(performance.now() - t0);
    this.started = true;
    const state = await getTunnelState().catch(() => null);
    this.tunnelState = state?.state ?? null;
  }

  snapshot(): TunnelSnapshot {
    return { setupMs: this.setupMs, state: this.tunnelState };
  }

  async request(
    rawUrl: string,
    init: TransportRequestInit,
    meta: TransportRequestMeta,
  ): Promise<HttpResult> {
    const url = parseHttpsUrl(rawUrl);
    if (!this.started || this.closed) {
      throw new FlowError('Mixnet tunnel is not ready; refusing request (fail-closed)');
    }

    const timeoutMs = init.timeoutMs ?? this.defaultTimeoutMs;
    const startedAt = new Date().toISOString();
    const t0 = performance.now();

    try {
      // mixFetch does not always honour the abort signal when the exit stalls, so a
      // separate timer bounds the whole request (headers and body).
      const { response, bodyText } = await withDeadline(
        (async () => {
          const response = await mixFetch(url.href, {
            method: init.method,
            headers: init.headers,
            body: init.body,
            signal: AbortSignal.timeout(timeoutMs),
          });
          return { response, bodyText: await response.text() };
        })(),
        timeoutMs + 1_000,
      );
      const durationMs = Math.round(performance.now() - t0);
      this.emit({
        flowId: meta.flowId,
        step: meta.step,
        route: 'mixnet',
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
        route: 'mixnet',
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
      throw new TransportError(`Mixnet request failed (${url.host}): ${message}`, url.host, {
        cause: error,
      });
    }
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    if (this.started) {
      await disconnectMixTunnel().catch(() => {});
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

function withDeadline<T>(work: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`no response within ${ms}ms`)), ms);
  });
  return Promise.race([work, deadline]).finally(() => clearTimeout(timer));
}
