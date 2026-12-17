import http from 'node:http';
import net from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { BypassMonitor } from '../src/core/egress-guard.js';
import {
  lookupNymExitNode,
  matchNymExitNodeFromPayload,
  NYM_DESCRIBED_NODES_URL,
} from '../src/core/nym-directory.js';

// Documentation-range addresses only (RFC 5737 / RFC 3849).
const EXIT_IP = '198.51.100.23';
const OTHER_IP = '192.0.2.77';

function node(id: number, ips: string[], extra: Record<string, unknown> = {}) {
  return {
    node_id: id,
    description: {
      host_information: {
        ip_address: ips,
        hostname: `node-${id}.example`,
        keys: { ed25519: `ed25519-key-${id}` },
      },
      declared_role: { mixnode: false, entry: true, exit_nr: true, exit_ipr: false },
      auxiliary_details: { location: 'DE' },
      ...extra,
    },
  };
}

const PAYLOAD = {
  pagination: { total: 3, page: 0, size: 3 },
  data: [node(1, [OTHER_IP]), node(2259, [EXIT_IP]), node(7, ['2001:db8::1'])],
};

describe('matchNymExitNodeFromPayload', () => {
  it('matches an exit address and returns only public node fields', () => {
    const match = matchNymExitNodeFromPayload(EXIT_IP, PAYLOAD);
    expect(match).toMatchObject({
      matched: true,
      totalNodesChecked: 3,
      nodeId: 2259,
      hostname: 'node-2259.example',
      location: 'DE',
      ed25519Key: 'ed25519-key-2259',
      exitIpr: false,
      exitNr: true,
    });
    expect(Number.isNaN(Date.parse(match.checkedAt))).toBe(false);
    expect(JSON.stringify(match)).not.toContain(EXIT_IP);
  });

  it('normalizes IPv6 brackets, case and IPv4-mapped addresses', () => {
    expect(matchNymExitNodeFromPayload('[2001:DB8::1]', PAYLOAD).nodeId).toBe(7);
    expect(matchNymExitNodeFromPayload(`::ffff:${EXIT_IP}`, PAYLOAD).nodeId).toBe(2259);
  });

  it('reports a miss with the number of nodes checked', () => {
    const match = matchNymExitNodeFromPayload('203.0.113.9', PAYLOAD);
    expect(match).toMatchObject({ matched: false, totalNodesChecked: 3 });
    expect(match.nodeId).toBeUndefined();
    expect(match.error).toBeUndefined();
  });

  it('fails closed on malformed payloads and skips malformed nodes', () => {
    for (const payload of [null, undefined, 'text', {}, { data: 'nodes' }]) {
      const match = matchNymExitNodeFromPayload(EXIT_IP, payload);
      expect(match).toMatchObject({ matched: false, totalNodesChecked: 0 });
      expect(match.error).toBeTruthy();
    }
    const messy = {
      data: [null, 42, { node_id: 3 }, { description: { host_information: { ip_address: 'x' } } }, node(9, [EXIT_IP])],
    };
    expect(matchNymExitNodeFromPayload(EXIT_IP, messy)).toMatchObject({ matched: true, nodeId: 9, totalNodesChecked: 5 });
  });
});

describe('lookupNymExitNode', () => {
  it('requests the described-nodes JSON and matches the exit', async () => {
    const calls: Array<{ url: string; accept: string | null }> = [];
    const fakeFetch = (async (input: string | URL | Request, init?: RequestInit) => {
      calls.push({ url: String(input), accept: new Headers(init?.headers).get('accept') });
      return new Response(JSON.stringify(PAYLOAD), { status: 200 });
    }) as typeof fetch;

    const match = await lookupNymExitNode(EXIT_IP, fakeFetch);
    expect(calls).toEqual([{ url: NYM_DESCRIBED_NODES_URL, accept: 'application/json' }]);
    expect(match).toMatchObject({ matched: true, nodeId: 2259 });
  });

  it('turns HTTP, JSON and network failures into an unmatched result without the IP', async () => {
    const failures: Array<typeof fetch> = [
      (async () => new Response('busy', { status: 503 })) as typeof fetch,
      (async () => new Response('<html>', { status: 200 })) as typeof fetch,
      (async () => {
        throw new Error('getaddrinfo ENOTFOUND validator.nymtech.net');
      }) as typeof fetch,
    ];
    for (const fakeFetch of failures) {
      const match = await lookupNymExitNode(EXIT_IP, fakeFetch);
      expect(match).toMatchObject({ matched: false, totalNodesChecked: 0 });
      expect(match.error).toBeTruthy();
      expect(JSON.stringify(match)).not.toContain(EXIT_IP);
    }
  });
});

describe('BypassMonitor negative control', () => {
  let monitor: BypassMonitor | undefined;
  let server: http.Server | undefined;

  afterEach(async () => {
    monitor?.stop();
    monitor = undefined;
    if (server) {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server!.close(() => resolve()));
      server = undefined;
    }
  });

  async function listen(): Promise<number> {
    server = http.createServer((_req, res) => res.end());
    await new Promise<void>((resolve) => server!.listen(0, '127.0.0.1', () => resolve()));
    return (server.address() as net.AddressInfo).port;
  }

  async function dial(port: number): Promise<void> {
    const socket = net.connect({ host: '127.0.0.1', port });
    await new Promise<void>((resolve, reject) => {
      socket.once('connect', () => resolve());
      socket.once('error', reject);
    });
    await new Promise((resolve) => setTimeout(resolve, 50));
    socket.destroy();
  }

  it('records a raw app-phase TCP socket to a non-tunnel host as a violation', async () => {
    const port = await listen();
    monitor = new BypassMonitor({ getPhase: () => 'app' });
    monitor.start();
    expect(monitor.tunnelHosts.has('127.0.0.1')).toBe(false);

    await dial(port);

    expect(monitor.violations).toHaveLength(1);
    expect(monitor.violations[0]).toMatchObject({ phase: 'app', host: '127.0.0.1', port, action: 'recorded' });
    expect(monitor.appConnections()).toHaveLength(1);
  });

  it('does not flag a host frozen as a tunnel host during setup', async () => {
    const port = await listen();
    let phase = 'setup';
    monitor = new BypassMonitor({ getPhase: () => phase });
    monitor.start();

    await dial(port);
    monitor.freezeTunnelHosts();
    phase = 'app';
    await dial(port);

    expect(monitor.tunnelHosts.has('127.0.0.1')).toBe(true);
    expect(monitor.appConnections()).toHaveLength(1);
    expect(monitor.violations).toHaveLength(0);
  });
});
