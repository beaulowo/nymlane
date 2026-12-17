import {
  BSC_TESTNET,
  BSC_TESTNET_WBNB,
  DEFILLAMA_BNB_PRICE_URL,
  MULTICALL3_ADDRESS,
  OPBNB_MAINNET,
  OPBNB_WBNB,
} from '../bnb/chains.js';
import type { Route } from './types.js';

export type FlowKind = 'user-flow' | 'nym-control' | 'benchmark' | 'website';

export interface OutboundFlowDefinition {
  id: string;
  kind: FlowKind;
  route: Route;
  destination: string;
  chain: string | null;
  summary: string;
  reason?: string;
  rpcMethods?: string[];
}

export interface UserFlowDefinition extends OutboundFlowDefinition {
  kind: 'user-flow';
  route: 'mixnet';
  steps: string[];
}

export const USER_FLOWS: readonly UserFlowDefinition[] = [
  {
    id: 'balance-sync',
    kind: 'user-flow',
    route: 'mixnet',
    destination: 'https://bsc-dataseed.bnbchain.org',
    chain: 'BSC mainnet (56)',
    summary: 'Private BNB, WBNB, USDT, CAKE balance and nonce sync in one RPC batch.',
    rpcMethods: [
      'eth_blockNumber',
      'eth_getBalance',
      'eth_getTransactionCount',
      'eth_call:WBNB.balanceOf',
      'eth_call:USDT.balanceOf',
      'eth_call:CAKE.balanceOf',
    ],
    steps: ['Single JSON-RPC batch over one mixnet HTTPS request'],
  },
  {
    id: 'agent-quote',
    kind: 'user-flow',
    route: 'mixnet',
    destination: `https://bsc-dataseed.bnbchain.org, ${new URL(DEFILLAMA_BNB_PRICE_URL).origin}`,
    chain: 'BSC mainnet (56)',
    summary:
      'Agent pre-trade brief: WBNB/USDT and WBNB/CAKE PancakeSwap V2 quotes plus gas price, with the DeFiLlama BNB/USD spot price.',
    rpcMethods: [
      'eth_blockNumber',
      'eth_gasPrice',
      'eth_call:PancakeRouter.getAmountsOut(BNB->USDT)',
      'eth_call:PancakeRouter.getAmountsOut(BNB->CAKE)',
      'GET coins.llama.fi/prices/current/coingecko:binancecoin',
    ],
    steps: [
      'Single JSON-RPC batch over one mixnet HTTPS request',
      'DeFiLlama BNB/USD price API over a parallel mixnet HTTPS request',
    ],
  },
  {
    id: 'opbnb-sync',
    kind: 'user-flow',
    route: 'mixnet',
    destination: OPBNB_MAINNET.rpcUrl,
    chain: 'opBNB mainnet (204)',
    summary: `opBNB L2 balance sync: chain check, block, gas price and one Multicall3 call for BNB and predeploy WBNB (${OPBNB_WBNB}).`,
    rpcMethods: [
      'eth_chainId',
      'eth_blockNumber',
      'eth_gasPrice',
      `eth_call:Multicall3(${MULTICALL3_ADDRESS}).aggregate3[getEthBalance, WBNB.balanceOf]`,
    ],
    steps: ['Single JSON-RPC batch over one mixnet HTTPS request'],
  },
  {
    id: 'testnet-transfer',
    kind: 'user-flow',
    route: 'mixnet',
    destination: 'https://data-seed-prebsc-2-s1.bnbchain.org:8545',
    chain: 'BSC testnet (97)',
    summary:
      'Local signing and broadcast of a small BNB testnet transfer, then receipt confirmation, all reads and writes over the mixnet.',
    rpcMethods: [
      'eth_chainId',
      'eth_getTransactionCount',
      'eth_gasPrice',
      'eth_estimateGas',
      'eth_getBalance',
      'eth_sendRawTransaction',
      'eth_getTransactionReceipt',
      'eth_getTransactionByHash',
    ],
    steps: [
      'Preflight batch: chain id, nonce, gas price, gas estimate, balance',
      'Sign locally (legacy tx, chain 97)',
      'Broadcast raw transaction over mixnet',
      'Poll receipt + transaction over mixnet until confirmed',
    ],
  },
  {
    id: 'testnet-wbnb-wrap',
    kind: 'user-flow',
    route: 'mixnet',
    destination: BSC_TESTNET.rpcUrl,
    chain: 'BSC testnet (97)',
    summary: `Contract write: local signing of WBNB.deposit() (${BSC_TESTNET_WBNB}) for a small tBNB amount, then the Deposit event and WBNB balance delta are verified, all over the mixnet.`,
    rpcMethods: [
      'eth_chainId',
      'eth_getTransactionCount',
      'eth_gasPrice',
      'eth_estimateGas',
      'eth_getBalance',
      'eth_call:WBNB.balanceOf',
      'eth_sendRawTransaction',
      'eth_getTransactionReceipt',
      'eth_getTransactionByHash',
    ],
    steps: [
      'Preflight batch: chain id, nonce, gas price, gas estimate, tBNB and WBNB balance',
      'Sign WBNB.deposit() locally (legacy tx, chain 97)',
      'Broadcast raw transaction over mixnet',
      'Poll receipt until confirmed and verify the Deposit event',
      'Read WBNB balance again and compute the delta',
    ],
  },
];

export const SUPPORT_FLOWS: readonly OutboundFlowDefinition[] = [
  {
    id: 'nym-topology-bootstrap',
    kind: 'nym-control',
    route: 'clearnet',
    destination: 'https://validator.nymtech.net',
    chain: null,
    summary: 'Nym client fetches network topology and discovers exit gateways.',
    reason:
      'The Nym client must learn the mixnet topology before it can send a packet. Required by the Nym SDK; no application payload.',
  },
  {
    id: 'nym-entry-gateway',
    kind: 'nym-control',
    route: 'clearnet',
    destination: 'wss://<entry-gateway>:9001',
    chain: null,
    summary: 'Nym client WebSocket carrying Sphinx packets to the entry gateway.',
    reason:
      'Entry gateway is the first hop for mixnet packets. It sees the user IP and that Nym is in use, but not destinations or payloads.',
  },
  {
    id: 'report-echo-mixnet',
    kind: 'benchmark',
    route: 'mixnet',
    destination: 'https://api.ipify.org',
    chain: null,
    summary: 'Source-IP echo through the mixnet for the routing report positive proof.',
  },
  {
    id: 'report-echo-direct',
    kind: 'benchmark',
    route: 'clearnet',
    destination: 'https://api.ipify.org',
    chain: null,
    summary: 'Source-IP echo on clearnet for direct comparison in the routing report.',
    reason: 'Direct half of the source-IP comparison; benchmark-only, never used by a user flow.',
  },
  {
    id: 'report-direct-baseline',
    kind: 'benchmark',
    route: 'clearnet',
    destination: 'same RPC hosts as user flows',
    chain: 'BSC mainnet/testnet',
    summary: 'Direct latency baseline for every measured flow.',
    reason:
      'Required to compute latency with and without the mixnet. Runs only in the report harness baseline phase; unavailable to the shielded runtime.',
  },
  {
    id: 'dashboard-tunnel-health',
    kind: 'website',
    route: 'mixnet',
    destination: 'https://bsc-dataseed.bnbchain.org',
    chain: 'BSC mainnet (56)',
    summary:
      'Hosted dashboard only: an eth_blockNumber probe through the mixnet every 30 seconds while idle keeps the tunnel warm and replaces it if it stalls.',
    rpcMethods: ['eth_blockNumber'],
  },
  {
    id: 'browser-user-flows',
    kind: 'website',
    route: 'mixnet',
    destination: 'https://bsc-dataseed.bnbchain.org, https://opbnb-mainnet-rpc.bnbchain.org, https://coins.llama.fi',
    chain: 'BSC mainnet (56), opBNB mainnet (204)',
    summary:
      "Browser mode: balance-sync, agent-quote and opbnb-sync run in the visitor's browser through a Nym client in a Web Worker, so the RPC and API providers see a Nym exit instead of the visitor.",
    rpcMethods: ['same as balance-sync, agent-quote and opbnb-sync'],
  },
  {
    id: 'wallet-testnet',
    kind: 'website',
    route: 'mixnet',
    destination: BSC_TESTNET.rpcUrl,
    chain: 'BSC testnet (97)',
    summary: 'The browser wallet reads tBNB, checks fees, signs in the tab after review and verifies the transaction receipt over Nym.',
    rpcMethods: ['eth_chainId', 'eth_blockNumber', 'eth_getBalance', 'same as testnet-transfer'],
  },
  {
    id: 'chrome-extension-wallet',
    kind: 'website',
    route: 'mixnet',
    destination: BSC_TESTNET.rpcUrl,
    chain: 'BSC testnet (97)',
    summary:
      'Chrome MV3 extension: an EIP-6963 provider for dApps whose balance reads and approved testnet transfers run through a Nym client in an offscreen document.',
    rpcMethods: ['eth_chainId', 'eth_getBalance', 'same as testnet-transfer'],
  },
  {
    id: 'tri-transport-checks',
    kind: 'benchmark',
    route: 'mixnet',
    destination: 'mix-dns: bsc-dataseed.bnbchain.org, opbnb-mainnet-rpc.bnbchain.org; mix-websocket: wss://bsc-rpc.publicnode.com',
    chain: 'BSC mainnet (56), opBNB mainnet (204)',
    summary:
      'Benchmark and CLI only: hostname resolution through mix-dns, and an eth_subscribe newHeads stream through mix-websocket that must deliver live BSC blocks.',
    rpcMethods: ['eth_subscribe:newHeads', 'eth_unsubscribe'],
  },
  {
    id: 'browser-tunnel-keepalive',
    kind: 'website',
    route: 'mixnet',
    destination: 'https://bsc-dataseed.bnbchain.org',
    chain: 'BSC mainnet (56)',
    summary:
      'Browser mode: an eth_chainId request through the mixnet right after connecting, to reject a route whose exit does not answer, then every 30 seconds while the tab is visible, for up to 10 minutes after the last use, so the tunnel does not stall between runs.',
    rpcMethods: ['eth_chainId'],
  },
  {
    id: 'browser-exit-ip-echo',
    kind: 'website',
    route: 'mixnet',
    destination: 'https://api.ipify.org',
    chain: null,
    summary:
      'Browser mode, on request: source-IP echo through the mixnet, shown next to the address this site sees, so the visitor can compare the two.',
  },
  {
    id: 'browser-nym-control',
    kind: 'nym-control',
    route: 'clearnet',
    destination: 'https://validator.nymtech.net, wss://<entry-gateway>',
    chain: null,
    summary: "Browser mode: the visitor's Nym client fetches topology and connects to its entry gateway.",
    reason:
      'Same as nym-topology-bootstrap and nym-entry-gateway, from the browser. The page CSP allows only these besides this site; the worker shim refuses any other HTTPS.',
  },
  {
    id: 'wallet-ohttp',
    kind: 'website',
    route: 'clearnet',
    destination: 'Configured OHTTP relay and fixed gateway',
    chain: 'BSC testnet (97)',
    summary: 'Relay builds only. Encrypted testnet balance requests go to a relay. The gateway uses Nym for BSC.',
    reason: 'A preconnected gateway avoids browser startup. The relay sees the client IP, the gateway sees the address. Independent operators are required for separation.',
  },
  {
    id: 'nym-directory-exit-check',
    kind: 'nym-control',
    route: 'clearnet',
    destination: 'https://validator.nymtech.net',
    chain: null,
    summary:
      'The optional Compare IPs button on the dashboard asks this site’s /api/exit-node to match the Nym exit IP against the public Nym directory.',
    reason:
      'Wallet and agent flows never call this endpoint. The server caches the directory for 5 minutes and matches the exit IP locally. The benchmark checks the directory after the measured flows.',
  },
  {
    id: 'browser-client-ip',
    kind: 'website',
    route: 'clearnet',
    destination: 'dashboard origin (self-hosted)',
    chain: null,
    summary: 'Browser mode, on request: this site tells the visitor which IP address it sees for them.',
    reason: 'The visitor already sends this IP to the site when loading the page; it is returned to them only and not stored.',
  },
  {
    id: 'dashboard-static-assets',
    kind: 'website',
    route: 'clearnet',
    destination: 'dashboard origin (self-hosted)',
    chain: null,
    summary: 'Browser loads the dashboard HTML/CSS/JS from its own origin.',
    reason:
      'The browser must load the app itself. No wallet address, RPC payload, or API credential is in these requests.',
  },
];

export const OUTBOUND_FLOW_CATALOG: readonly OutboundFlowDefinition[] = [
  ...USER_FLOWS,
  ...SUPPORT_FLOWS,
];

export function userFlowById(id: string): UserFlowDefinition | undefined {
  return USER_FLOWS.find((flow) => flow.id === id);
}
