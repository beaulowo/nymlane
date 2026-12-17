import { describe, expect, it } from 'vitest';
import {
  OUTBOUND_FLOW_CATALOG,
  SUPPORT_FLOWS,
  USER_FLOWS,
  userFlowById,
} from '../src/core/registry.js';

describe('outbound flow registry', () => {
  it('freezes exactly the five user flows, all mixnet', () => {
    expect(USER_FLOWS.map((flow) => flow.id)).toEqual([
      'balance-sync',
      'agent-quote',
      'opbnb-sync',
      'testnet-transfer',
      'testnet-wbnb-wrap',
    ]);
    expect(USER_FLOWS.every((flow) => flow.route === 'mixnet')).toBe(true);
    expect(USER_FLOWS.every((flow) => flow.destination.startsWith('https://'))).toBe(true);
    expect(USER_FLOWS.every((flow) => flow.steps.length > 0)).toBe(true);
  });

  it('pins each user flow to its chain and destination', () => {
    expect(userFlowById('balance-sync')?.chain).toBe('BSC mainnet (56)');
    expect(userFlowById('agent-quote')?.chain).toBe('BSC mainnet (56)');
    expect(userFlowById('agent-quote')?.destination).toContain('https://coins.llama.fi');
    expect(userFlowById('opbnb-sync')?.chain).toBe('opBNB mainnet (204)');
    expect(userFlowById('opbnb-sync')?.destination).toBe('https://opbnb-mainnet-rpc.bnbchain.org');
    expect(userFlowById('opbnb-sync')?.rpcMethods?.join(' ')).toContain('Multicall3');
    expect(userFlowById('testnet-transfer')?.chain).toBe('BSC testnet (97)');
    expect(userFlowById('testnet-wbnb-wrap')?.chain).toBe('BSC testnet (97)');
    expect(userFlowById('testnet-wbnb-wrap')?.rpcMethods).toContain('eth_sendRawTransaction');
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

  it('lists the wallet, extension, tri-transport and directory support flows', () => {
    const byId = new Map(SUPPORT_FLOWS.map((flow) => [flow.id, flow]));
    expect(byId.get('wallet-testnet')?.route).toBe('mixnet');
    expect(byId.get('wallet-ohttp')?.route).toBe('clearnet');
    expect(byId.get('chrome-extension-wallet')).toMatchObject({
      route: 'mixnet',
      chain: 'BSC testnet (97)',
    });
    expect(byId.get('chrome-extension-wallet')?.summary).toContain('EIP-6963');
    expect(byId.get('tri-transport-checks')?.route).toBe('mixnet');
    expect(byId.get('tri-transport-checks')?.destination).toContain('wss://bsc-rpc.publicnode.com');
    expect(byId.get('nym-directory-exit-check')).toMatchObject({
      route: 'clearnet',
      destination: 'https://validator.nymtech.net',
    });
    expect(byId.get('nym-directory-exit-check')?.reason?.length ?? 0).toBeGreaterThan(30);
  });

  it('keeps flow ids unique across the catalog', () => {
    const ids = OUTBOUND_FLOW_CATALOG.map((flow) => flow.id);
    expect(new Set(ids).size).toBe(ids.length);
  });

  it('exposes only user flows through userFlowById', () => {
    expect(userFlowById('balance-sync')?.route).toBe('mixnet');
    expect(userFlowById('report-direct-baseline')).toBeUndefined();
  });
});
