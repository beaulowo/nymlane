import dgram from 'node:dgram';
import dc from 'node:diagnostics_channel';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import tls from 'node:tls';
import { BypassBlockedError } from './errors.js';
import type {
  BlockedGuardAttempt,
  BypassViolation,
  RuntimePhase,
  TcpConnectionRecord,
} from './types.js';

export interface BypassMonitorOptions {
  getPhase: () => RuntimePhase | string;
  maxRecords?: number;
}

interface SocketLike {
  once(event: 'lookup', listener: (err: Error | null, address: string, family: number, host: string) => void): unknown;
  on(event: 'connectionAttempt', listener: (ip: string, port: number) => void): unknown;
  destroy(): unknown;
}

interface NetClientSocketMessage {
  socket: SocketLike;
}

/**
 * The Node version floor required for `net.client.socket` to publish sockets created by
 * native fetch, WebSocket, node:http and node:https. Mirrors Nym's routing-report check.
 */
export function isBypassCheckSupported(version: string = process.versions.node): boolean {
  const [major = 0, minor = 0] = version.split('.').map(Number);
  return major === 22 ? minor >= 17 : major === 24 ? minor >= 2 : major >= 25;
}

/**
 * Independent observer for accidental native egress. It sees new TCP connections via
 * Node's `net.client.socket` diagnostics channel. In the app phase, any connection to a
 * host outside the recorded Nym tunnel hosts is recorded as a violation, which fails the
 * run. It does not destroy sockets: doing so from inside `connectionAttempt` breaks Node's
 * own connect path. Enforcement is the job of `installEgressGuard`.
 */
export class BypassMonitor {
  private readonly getPhase: () => RuntimePhase | string;
  private readonly maxRecords: number;
  private subscribed = false;
  private readonly onSocket = (message: unknown): void => {
    const { socket } = message as NetClientSocketMessage;
    if (!socket) return;
    const openedIn = this.getPhase();
    let host: string | undefined;
    let recorded = false;

    socket.once('lookup', (_error, _address, _family, name) => {
      if (name) host = name;
    });
    socket.on('connectionAttempt', (ip: string, port: number) => {
      if (recorded) return;
      recorded = true;
      const record: TcpConnectionRecord = {
        phase: openedIn,
        host: host ?? ip,
        port,
        at: new Date().toISOString(),
      };
      if (this.connections.length < this.maxRecords) {
        this.connections.push(record);
      }
      if (openedIn === 'app' && !this.isTunnelHost(record.host)) {
        this.violations.push({ ...record, action: 'recorded' });
      }
    });
  };

  readonly connections: TcpConnectionRecord[] = [];
  readonly violations: BypassViolation[] = [];
  readonly tunnelHosts = new Set<string>();

  constructor(options: BypassMonitorOptions) {
    this.getPhase = options.getPhase;
    this.maxRecords = options.maxRecords ?? 2_000;
  }

  start(): void {
    if (this.subscribed) return;
    if (!isBypassCheckSupported()) {
      throw new Error(
        `Node.js ${process.versions.node} does not publish every TCP socket on net.client.socket; ` +
          'use Node.js 22.17+, 24.2+ or 25+.',
      );
    }
    dc.subscribe('net.client.socket', this.onSocket);
    this.subscribed = true;
  }

  stop(): void {
    if (!this.subscribed) return;
    dc.unsubscribe('net.client.socket', this.onSocket);
    this.subscribed = false;
  }

  /**
   * Freeze the hosts contacted during tunnel setup as the only native destinations the
   * app phase may use (the Nym API and the entry gateway). Call once setup completes.
   */
  freezeTunnelHosts(): void {
    this.tunnelHosts.clear();
    for (const connection of this.connections) {
      if (connection.phase === 'setup') {
        this.tunnelHosts.add(connection.host.toLowerCase());
      }
    }
  }

  private isTunnelHost(host: string): boolean {
    return this.tunnelHosts.has(host.toLowerCase());
  }

  setupConnections(): TcpConnectionRecord[] {
    return this.connections.filter((c) => c.phase === 'setup');
  }

  appConnections(): TcpConnectionRecord[] {
    return this.connections.filter((c) => c.phase === 'app');
  }

  baselineConnections(): TcpConnectionRecord[] {
    return this.connections.filter((c) => c.phase === 'baseline');
  }
}

type AnyFn = (...args: any[]) => any;

export interface EgressGuardOptions {
  allowedHosts: Iterable<string>;
  onBlocked?: (attempt: BlockedGuardAttempt) => void;
}

export interface EgressGuardHandle {
  readonly blocked: BlockedGuardAttempt[];
  readonly installed: boolean;
  restore(): void;
}

function normalizeHost(host: string | undefined | null): string {
  if (!host) return '';
  return host.replace(/^\[|\]$/g, '').toLowerCase();
}

function hostnameFromArgs(first: unknown, second?: unknown): { host: string; destination: string } {
  if (typeof first === 'string' || first instanceof URL) {
    const raw = typeof first === 'string' ? first : first.href;
    try {
      const url = new URL(raw);
      let host = url.hostname;
      if (second && typeof second === 'object') {
        const opts = second as Record<string, unknown>;
        if (typeof opts.hostname === 'string' && opts.hostname) host = opts.hostname;
        else if (typeof opts.host === 'string' && opts.host) host = opts.host;
      }
      return { host, destination: url.href };
    } catch {
      return { host: '', destination: raw.slice(0, 120) };
    }
  }
  if (first && typeof first === 'object') {
    const opts = first as Record<string, unknown>;
    const host =
      (typeof opts.hostname === 'string' && opts.hostname) ||
      (typeof opts.host === 'string' && opts.host) ||
      'localhost';
    const protocol = typeof opts.protocol === 'string' ? opts.protocol : 'https:';
    const port = opts.port !== undefined ? `:${String(opts.port)}` : '';
    return { host, destination: `${protocol}//${host}${port}` };
  }
  return { host: '', destination: String(first).slice(0, 120) };
}

function hostnameForSocket(api: string, args: unknown[]): { host: string; destination: string } {
  const first = args[0];
  if (first && typeof first === 'object') {
    const opts = first as Record<string, unknown>;
    if (typeof opts.path === 'string' && opts.path && !opts.host && !opts.hostname) {
      return { host: '', destination: `unix:${opts.path}` };
    }
    const host =
      (typeof opts.hostname === 'string' && opts.hostname) ||
      (typeof opts.host === 'string' && opts.host) ||
      (typeof opts.servername === 'string' && opts.servername) ||
      'localhost';
    const port = opts.port !== undefined ? `:${String(opts.port)}` : '';
    return { host, destination: `${api === 'tls.connect' ? 'tls' : 'tcp'}://${host}${port}` };
  }
  if (typeof first === 'number' || (typeof first === 'string' && /^\d+$/.test(first))) {
    const second = typeof args[1] === 'string' ? args[1] : 'localhost';
    return { host: second, destination: `tcp://${second}:${first}` };
  }
  return { host: '', destination: `${api}(${String(first).slice(0, 80)})` };
}

/**
 * Application-level fail-closed guard. It blocks the common native egress APIs for
 * destinations outside the recorded Nym tunnel hosts. This is not a kernel firewall:
 * native addons, child processes, and direct syscalls are outside its reach and are
 * covered only by deployment-level controls.
 */
export function installEgressGuard(options: EgressGuardOptions): EgressGuardHandle {
  const allowed = new Set([...options.allowedHosts].map(normalizeHost));
  const blocked: BlockedGuardAttempt[] = [];
  let installed = true;

  const assertAllowed = (api: string, host: string | undefined, destination: string): void => {
    const normalized = normalizeHost(host);
    if (normalized && allowed.has(normalized)) return;
    const attempt: BlockedGuardAttempt = {
      api,
      destination,
      at: new Date().toISOString(),
    };
    blocked.push(attempt);
    try {
      options.onBlocked?.(attempt);
    } catch {
      // Never let a logging callback reopen egress.
    }
    throw new BypassBlockedError(api, destination);
  };

  const originalFetch = globalThis.fetch;
  const originalHttpRequest = http.request;
  const originalHttpGet = http.get;
  const originalHttpsRequest = https.request;
  const originalHttpsGet = https.get;
  const originalNetConnect = net.connect;
  const originalNetCreateConnection = net.createConnection;
  const originalTlsConnect = tls.connect;
  const originalDgramCreateSocket = dgram.createSocket;
  const originalWebSocket = (globalThis as { WebSocket?: unknown }).WebSocket;

  const guardedFetch = ((input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
    const url =
      typeof input === 'string'
        ? input
        : input instanceof URL
          ? input.href
          : typeof (input as { url?: unknown }).url === 'string'
            ? (input as { url: string }).url
            : String(input);
    let host = '';
    try {
      host = new URL(url).hostname;
    } catch {
      // Invalid URL cannot be routed; record and block it as egress.
    }
    assertAllowed('fetch', host, url.slice(0, 200));
    return originalFetch(input, init);
  }) as typeof fetch;

  const guardHttp = (
    api: string,
    original: AnyFn,
  ): AnyFn => {
    return (...args: any[]) => {
      const { host, destination } = hostnameFromArgs(args[0], args[1]);
      assertAllowed(api, host, destination);
      return original.apply(http, args);
    };
  };

  const guardHttps = (
    api: string,
    original: AnyFn,
  ): AnyFn => {
    return (...args: any[]) => {
      const { host, destination } = hostnameFromArgs(args[0], args[1]);
      assertAllowed(api, host, destination);
      return original.apply(https, args);
    };
  };

  const guardSocketConnect = (
    api: string,
    original: AnyFn,
    receiver: unknown,
  ): AnyFn => {
    return (...args: any[]) => {
      const { host, destination } = hostnameForSocket(api, args);
      assertAllowed(api, host, destination);
      return original.apply(receiver, args);
    };
  };

  globalThis.fetch = guardedFetch;
  http.request = guardHttp('http.request', originalHttpRequest as unknown as AnyFn) as typeof http.request;
  http.get = guardHttp('http.get', originalHttpGet as unknown as AnyFn) as typeof http.get;
  https.request = guardHttps('https.request', originalHttpsRequest as unknown as AnyFn) as typeof https.request;
  https.get = guardHttps('https.get', originalHttpsGet as unknown as AnyFn) as typeof https.get;
  net.connect = guardSocketConnect('net.connect', originalNetConnect as unknown as AnyFn, net) as typeof net.connect;
  net.createConnection = guardSocketConnect(
    'net.createConnection',
    originalNetCreateConnection as unknown as AnyFn,
    net,
  ) as typeof net.createConnection;
  tls.connect = guardSocketConnect('tls.connect', originalTlsConnect as unknown as AnyFn, tls) as typeof tls.connect;
  dgram.createSocket = ((..._args: unknown[]) => {
    assertAllowed('dgram.createSocket', '', 'udp:*');
    return undefined;
  }) as unknown as typeof dgram.createSocket;

  if (typeof originalWebSocket === 'function') {
    const NativeWebSocket = originalWebSocket as {
      new (url: string | URL, protocols?: string | string[]): object;
    };
    class GuardedWebSocket extends NativeWebSocket {
      constructor(url: string | URL, protocols?: string | string[]) {
        const href = typeof url === 'string' ? url : url.href;
        let host = '';
        try {
          const parsed = new URL(href);
          host = parsed.hostname;
        } catch {
          // Invalid WebSocket URL: block it.
        }
        const normalized = normalizeHost(host);
        if (!normalized || !allowed.has(normalized)) {
          const attempt: BlockedGuardAttempt = {
            api: 'WebSocket',
            destination: href.slice(0, 200),
            at: new Date().toISOString(),
          };
          blocked.push(attempt);
          try {
            options.onBlocked?.(attempt);
          } catch {
            // Logging must not weaken enforcement.
          }
          throw new BypassBlockedError('WebSocket', href.slice(0, 200));
        }
        if (protocols === undefined) super(url);
        else super(url, protocols);
      }
    }
    (globalThis as { WebSocket?: unknown }).WebSocket = GuardedWebSocket;
  }

  return {
    blocked,
    get installed() {
      return installed;
    },
    restore(): void {
      if (!installed) return;
      installed = false;
      globalThis.fetch = originalFetch;
      http.request = originalHttpRequest;
      http.get = originalHttpGet;
      https.request = originalHttpsRequest;
      https.get = originalHttpsGet;
      net.connect = originalNetConnect;
      net.createConnection = originalNetCreateConnection;
      tls.connect = originalTlsConnect;
      dgram.createSocket = originalDgramCreateSocket;
      if (originalWebSocket !== undefined) {
        (globalThis as { WebSocket?: unknown }).WebSocket = originalWebSocket;
      }
    },
  };
}
