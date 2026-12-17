/**
 * Node-only checks for the two other Nym transports, run on the tunnel the runtime already
 * opened: DNS over the mixnet (`mixDNS`) and a WebSocket over the mixnet (`MixWebSocket`).
 * There is no clearnet path here: a failure is reported, never retried over a native socket.
 */
import { isIP } from 'node:net';
import { performance } from 'node:perf_hooks';
import { mixDNS } from '@nymproject/mix-dns';
import { MixWebSocket } from '@nymproject/mix-websocket';

export interface MixDnsCheckItem {
  hostname: string;
  ok: boolean;
  resolvedIp?: string;
  durationMs: number;
  error?: string;
}

export interface MixWsHead {
  blockNumber: string;
  blockHash: string;
}

export interface MixWsCheckResult {
  url: string;
  ok: boolean;
  subscriptionId?: string;
  heads: MixWsHead[];
  durationMs: number;
  error?: string;
}

const MIX_WS_OPEN = 1;
const CLOSE_TIMEOUT_MS = 5_000;

const message = (error: unknown): string => (error instanceof Error ? error.message : String(error));

function withTimeout<T>(promise: Promise<T>, ms: number, label: string): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${label} timed out after ${ms}ms`)), ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

export async function runMixDnsCheck(
  hostnames: string[],
  timeoutMs = 30_000,
): Promise<MixDnsCheckItem[]> {
  const items: MixDnsCheckItem[] = [];
  for (const hostname of hostnames) {
    const t0 = performance.now();
    try {
      const resolved = (await withTimeout(mixDNS(hostname), timeoutMs, `mixDNS(${hostname})`)).trim();
      if (isIP(resolved) === 0) throw new Error(`mixDNS returned a non-IP answer: ${resolved.slice(0, 60)}`);
      items.push({ hostname, ok: true, resolvedIp: resolved, durationMs: Math.round(performance.now() - t0) });
    } catch (error) {
      items.push({ hostname, ok: false, durationMs: Math.round(performance.now() - t0), error: message(error) });
    }
  }
  return items;
}

/**
 * Subscribe to `newHeads` over a mixnet WebSocket and wait for `targetHeads` live blocks.
 * The socket is always closed before returning, whether the check passed or not.
 */
export async function runMixWebSocketNewHeads(
  wssUrl = 'wss://bsc-rpc.publicnode.com',
  targetHeads = 2,
  timeoutMs = 45_000,
): Promise<MixWsCheckResult> {
  const t0 = performance.now();
  const heads: MixWsHead[] = [];
  let subscriptionId: string | undefined;
  let ws: MixWebSocket | undefined;
  let detach = (): void => {};

  try {
    const socket = new MixWebSocket(wssUrl);
    ws = socket;
    await withTimeout(
      new Promise<void>((resolve, reject) => {
        const onOpen = () => {
          const subscribe = { jsonrpc: '2.0', id: 1, method: 'eth_subscribe', params: ['newHeads'] };
          socket.send(JSON.stringify(subscribe)).catch(reject);
        };
        const onMessage = (event: Event) => {
          const data = (event as MessageEvent).data;
          const text = typeof data === 'string' ? data : new TextDecoder().decode(data as ArrayBuffer);
          let msg: {
            id?: unknown;
            result?: unknown;
            error?: { message?: unknown };
            method?: unknown;
            params?: { subscription?: unknown; result?: { number?: unknown; hash?: unknown } };
          };
          try {
            msg = JSON.parse(text);
          } catch {
            return;
          }
          if (msg.id === 1) {
            if (msg.error) {
              reject(new Error(`eth_subscribe failed: ${String(msg.error.message ?? 'unknown error')}`));
            } else if (typeof msg.result === 'string') {
              subscriptionId = msg.result;
            } else {
              reject(new Error('eth_subscribe returned no subscription id'));
            }
            return;
          }
          if (msg.method !== 'eth_subscription' || !subscriptionId) return;
          if (msg.params?.subscription !== subscriptionId) return;
          const { number, hash } = msg.params.result ?? {};
          if (typeof number !== 'string' || !/^0x[0-9a-f]+$/i.test(number)) return;
          if (typeof hash !== 'string' || !/^0x[0-9a-f]{64}$/i.test(hash)) return;
          heads.push({ blockNumber: BigInt(number).toString(), blockHash: hash });
          if (heads.length >= targetHeads) resolve();
        };
        const onError = (event: Event) => {
          reject(new Error(`MixWebSocket error: ${(event as Event & { message?: string }).message || 'unknown'}`));
        };
        const onClose = (event: Event) => {
          const code = (event as Event & { code?: number }).code;
          reject(new Error(`MixWebSocket closed after ${heads.length}/${targetHeads} heads (code ${code ?? 'unknown'})`));
        };
        socket.addEventListener('open', onOpen);
        socket.addEventListener('message', onMessage);
        socket.addEventListener('error', onError);
        socket.addEventListener('close', onClose);
        detach = () => {
          socket.removeEventListener('open', onOpen);
          socket.removeEventListener('message', onMessage);
          socket.removeEventListener('error', onError);
          socket.removeEventListener('close', onClose);
        };
      }),
      timeoutMs,
      `MixWebSocket newHeads x${targetHeads}`,
    );
    return {
      url: wssUrl,
      ok: true,
      subscriptionId,
      heads,
      durationMs: Math.round(performance.now() - t0),
    };
  } catch (error) {
    return {
      url: wssUrl,
      ok: false,
      ...(subscriptionId ? { subscriptionId } : {}),
      heads,
      durationMs: Math.round(performance.now() - t0),
      error: message(error),
    };
  } finally {
    detach();
    if (ws) {
      const socket = ws;
      // close() waits for the tunnel handle; bound it so a stalled tunnel cannot hang the caller.
      const shutdown = (async () => {
        if (subscriptionId && socket.readyState === MIX_WS_OPEN) {
          const unsubscribe = { jsonrpc: '2.0', id: 2, method: 'eth_unsubscribe', params: [subscriptionId] };
          await socket.send(JSON.stringify(unsubscribe)).catch(() => undefined);
        }
        await socket.close(1000, 'done');
      })();
      await withTimeout(shutdown, CLOSE_TIMEOUT_MS, 'MixWebSocket close').catch(() => undefined);
    }
  }
}
