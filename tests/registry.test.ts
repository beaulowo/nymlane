import { describe, expect, it } from 'vitest';
import {
  OUTBOUND_FLOW_CATALOG,
  SUPPORT_FLOWS,
  USER_FLOWS,
  userFlowById,
} from '../src/core/registry.js';

describe('outbound flow registry', () => {
  it('freezes exactly the three user flows, all mixnet', () => {
    expect(USER_FLOWS.map((flow) => flow.id)).toEqual([
      'balance-sync',
      'agent-quote',
      'testnet-transfer',
    ]);
    expect(USER_FLOWS.every((flow) => flow.route === 'mixnet')).toBe(true);
    expect(USER_FLOWS.every((flow) => flow.destination.startsWith('https://'))).toBe(true);
  });

  it('gives every non-user flow a purpose or reason, and every clearnet flow a reason', () => {
    for (const flow of SUPPORT_FLOWS) {
      expect(flow.summary.length).toBeGreaterThan(10);
      if (flow.route === 'clearnet') {
        expect(flow.reason?.length ?? 0).toBeGreaterThan(30);
      }
    }
  });

  it('includes both Nym tunnel clearnet flows required by the routing report', () => {
    const ids = new Set(OUTBOUND_FLOW_CATALOG.map((flow) => flow.id));
    expect(ids.has('nym-topology-bootstrap')).toBe(true);
    expect(ids.has('nym-entry-gateway')).toBe(true);
    expect(ids.has('report-echo-mixnet')).toBe(true);
    expect(ids.has('report-echo-direct')).toBe(true);
    expect(ids.has('report-direct-baseline')).toBe(true);
    expect(ids.has('dashboard-static-assets')).toBe(true);
  });

  it('exposes only user flows through userFlowById', () => {
    expect(userFlowById('balance-sync')?.route).toBe('mixnet');
    expect(userFlowById('report-direct-baseline')).toBeUndefined();
  });
});
