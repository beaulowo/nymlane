import dgram from 'node:dgram';
import http, { createServer, type Server } from 'node:http';
import https from 'node:https';
import net from 'node:net';
import tls from 'node:tls';
import { once } from 'node:events';
import { afterEach, describe, expect, it } from 'vitest';
import { BypassBlockedError } from '../src/core/errors.js';
import {
  BypassMonitor,
  installEgressGuard,
  isBypassCheckSupported,
  type EgressGuardHandle,
} from '../src/core/egress-guard.js';
import type { RuntimePhase } from '../src/core/types.js';

async function listenHttp(): Promise<{ server: Server; port: number }> {
  const server = createServer((_req, res) => {
    res.writeHead(200, { 'content-type': 'text/plain' });
    res.end('ok');
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('no port');
  return { server, port: address.port };
}

function closeServer(server: Server): Promise<void> {
  return new Promise((resolve) => server.close(() => resolve()));
}

describe('isBypassCheckSupported', () => {
  it('requires the Node versions that publish all sockets on net.client.socket', () => {
    expect(isBypassCheckSupported('22.17.0')).toBe(true);
    expect(isBypassCheckSupported('22.16.9')).toBe(false);
    expect(isBypassCheckSupported('24.2.0')).toBe(true);
    expect(isBypassCheckSupported('24.1.0')).toBe(false);
    expect(isBypassCheckSupported('25.0.0')).toBe(true);
    expect(isBypassCheckSupported('26.13.1')).toBe(true);
  });
});

describe('installEgressGuard', () => {
  let guard: EgressGuardHandle | null = null;
  let server: Server | null = null;

  afterEach(async () => {
    guard?.restore();
    guard = null;
    if (server) {
      await closeServer(server);
      server = null;
    }
  });

  it('blocks fetch to hosts outside the allowlist and records the attempt', async () => {
    guard = installEgressGuard({ allowedHosts: ['validator.nymtech.net'] });
    expect(() => globalThis.fetch('https://bsc-dataseed.bnbchain.org')).toThrow(
      BypassBlockedError,
    );
    expect(() => globalThis.fetch(new URL('https://example.com/path'))).toThrow(BypassBlockedError);
    // Host allowlisting is case-insensitive.
    expect(() => globalThis.fetch('https://EXAMPLE.COM/')).toThrow(BypassBlockedError);
    expect(guard.blocked.map((attempt) => attempt.api)).toEqual(['fetch', 'fetch', 'fetch']);
    expect(guard.blocked[0]?.destination).toContain('bsc-dataseed.bnbchain.org');
  });

  it('blocks node:http, node:https, sockets, tls, dgram and WebSocket egress', () => {
    guard = installEgressGuard({ allowedHosts: [] });
    // `http.request` lives on the default http export; https/tls/dgram/net are patched in place.
    const httpModule = http;
    expect(() => httpModule.request('http://example.com')).toThrow(BypassBlockedError);
    expect(() => https.request(new URL('https://example.com'))).toThrow(BypassBlockedError);
    expect(() => https.get('https://example.com')).toThrow(BypassBlockedError);
    expect(() => net.connect(443, 'example.com')).toThrow(BypassBlockedError);
    expect(() => net.connect({ host: 'example.com', port: 443 })).toThrow(BypassBlockedError);
    expect(() => tls.connect({ host: 'example.com', port: 443 })).toThrow(BypassBlockedError);
    expect(() => dgram.createSocket('udp4')).toThrow(BypassBlockedError);

    const apiNames = guard.blocked.map((attempt) => attempt.api);
    expect(apiNames).toEqual([
      'http.request',
      'https.request',
      'https.get',
      'net.connect',
      'net.connect',
      'tls.connect',
      'dgram.createSocket',
    ]);
  });

  it('blocks WebSocket connections when a native WebSocket exists', () => {
    const calls: string[] = [];
    const original = (globalThis as { WebSocket?: unknown }).WebSocket;
    try {
      class FakeWebSocket {
        constructor(url: string) {
          calls.push(url);
        }
      }
      (globalThis as { WebSocket?: unknown }).WebSocket = FakeWebSocket;
      guard = installEgressGuard({ allowedHosts: ['validator.nymtech.net'] });
      const WebSocketCtor = (globalThis as { WebSocket: new (url: string) => object }).WebSocket;
      expect(() => new WebSocketCtor('wss://example.com:9001/')).toThrow(BypassBlockedError);
      expect(() => new WebSocketCtor('wss://validator.nymtech.net:9001/')).not.toThrow();
      expect(calls).toEqual(['wss://validator.nymtech.net:9001/']);
    } finally {
      (globalThis as { WebSocket?: unknown }).WebSocket = original;
    }
  });

  it('lets allowed hosts through to a real local server', async () => {
    const listening = await listenHttp();
    server = listening.server;
    guard = installEgressGuard({ allowedHosts: ['127.0.0.1'] });
    const response = await globalThis.fetch(`http://127.0.0.1:${listening.port}/`);
    expect(response.status).toBe(200);
    expect(await response.text()).toBe('ok');
    expect(guard.blocked).toEqual([]);
  });

  it('restores every patched API on restore()', () => {
    const beforeFetch = globalThis.fetch;
    guard = installEgressGuard({ allowedHosts: [] });
    expect(globalThis.fetch).not.toBe(beforeFetch);
    guard.restore();
    expect(globalThis.fetch).toBe(beforeFetch);
    const restored = guard;
    expect(restored.installed).toBe(false);
    guard = null;
  });
});

describe('BypassMonitor', () => {
  let tcpServer: net.Server | null = null;
  let monitor: BypassMonitor | null = null;

  afterEach(async () => {
    monitor?.stop();
    monitor = null;
    if (tcpServer) {
      await new Promise<void>((resolve) => tcpServer!.close(() => resolve()));
      tcpServer = null;
    }
  });

  async function listenTcp(): Promise<number> {
    tcpServer = net.createServer((socket) => {
      socket.on('error', () => {});
      // Hold the connection open long enough for the monitor to observe it.
      socket.on('data', () => {});
    });
    tcpServer.listen(0, '0.0.0.0');
    await once(tcpServer, 'listening');
    const address = tcpServer.address();
    if (!address || typeof address === 'string') throw new Error('no port');
    return address.port;
  }

  async function dial(host: string, port: number): Promise<net.Socket> {
    const socket = net.connect(port, host);
    socket.on('error', () => {});
    await Promise.race([
      once(socket, 'connect').then(() => undefined),
      once(socket, 'close').then(() => undefined),
      new Promise<void>((resolve) => setTimeout(resolve, 1_500)),
    ]);
    return socket;
  }

  it('observes setup-phase connections and freezes them as tunnel hosts', async () => {
    const port = await listenTcp();
    let phase: RuntimePhase | string = 'setup';
    monitor = new BypassMonitor({ getPhase: () => phase });
    monitor.start();

    const setupSocket = await dial('127.0.0.1', port);
    expect(monitor.setupConnections()).toHaveLength(1);
    expect(monitor.setupConnections()[0]).toMatchObject({
      phase: 'setup',
      host: '127.0.0.1',
      port,
    });

    monitor.freezeTunnelHosts();
    expect([...monitor.tunnelHosts]).toEqual(['127.0.0.1']);

    // App-phase traffic to a recorded tunnel host is allowed.
    phase = 'app';
    const allowedSocket = await dial('127.0.0.1', port);
    expect(monitor.violations).toHaveLength(0);
    expect(monitor.appConnections()).toHaveLength(1);

    setupSocket.destroy();
    allowedSocket.destroy();
  });

  it('records app-phase connections outside the tunnel hosts as violations', async () => {
    const port = await listenTcp();
    let phase: RuntimePhase | string = 'setup';
    monitor = new BypassMonitor({ getPhase: () => phase });
    monitor.start();

    const setupSocket = await dial('127.0.0.1', port);
    monitor.freezeTunnelHosts();

    phase = 'app';
    const leakedSocket = await dial('127.0.0.2', port);
    // Let the diagnostics event deliver before asserting.
    await new Promise((resolve) => setTimeout(resolve, 50));

    expect(monitor.violations).toHaveLength(1);
    expect(monitor.violations[0]).toMatchObject({
      phase: 'app',
      host: '127.0.0.2',
      port,
      action: 'recorded',
    });

    leakedSocket.destroy();
    setupSocket.destroy();
  });
});
