import type { Address } from 'viem';

export type ChainKey = 'bsc' | 'bsc-testnet' | 'opbnb';

export interface ChainConfig {
  id: 56 | 97 | 204;
  key: ChainKey;
  name: string;
  rpcUrl: string;
  explorerTxUrl: string;
  nativeSymbol: string;
}

export const BSC_MAINNET: ChainConfig = {
  id: 56,
  key: 'bsc',
  name: 'BNB Smart Chain Mainnet',
  rpcUrl: 'https://bsc-dataseed.bnbchain.org',
  explorerTxUrl: 'https://bscscan.com/tx/',
  nativeSymbol: 'BNB',
};

export const BSC_TESTNET: ChainConfig = {
  id: 97,
  key: 'bsc-testnet',
  name: 'BNB Smart Chain Testnet',
  rpcUrl: 'https://data-seed-prebsc-2-s1.bnbchain.org:8545',
  explorerTxUrl: 'https://testnet.bscscan.com/tx/',
  nativeSymbol: 'tBNB',
};

export const OPBNB_MAINNET: ChainConfig = {
  id: 204,
  key: 'opbnb',
  name: 'opBNB Mainnet',
  rpcUrl: 'https://opbnb-mainnet-rpc.bnbchain.org',
  explorerTxUrl: 'https://opbnbscan.com/tx/',
  nativeSymbol: 'BNB',
};

export const OPBNB_WBNB: Address = '0x4200000000000000000000000000000000000006';
export const MULTICALL3_ADDRESS: Address = '0xcA11bde05977b3631167028862bE2a173976CA11';
export const BSC_TESTNET_WBNB: Address = '0xae13d989daC2f0dEbFf460aC112a837C89BAa7cd';
export const DEFILLAMA_BNB_PRICE_URL = 'https://coins.llama.fi/prices/current/coingecko:binancecoin';

export const CHAINS_BY_KEY = {
  bsc: BSC_MAINNET,
  'bsc-testnet': BSC_TESTNET,
  opbnb: OPBNB_MAINNET,
} as const satisfies Record<ChainKey, ChainConfig>;

export interface TokenConfig {
  symbol: string;
  name: string;
  address: Address;
  decimals: number;
}

// Addresses are lowercase; viem accepts lowercase and checksums are applied for display.
export const BSC_TOKENS = {
  WBNB: {
    symbol: 'WBNB',
    name: 'Wrapped BNB',
    address: '0xbb4cdb9cbd36b01bd1cbaebf2de08d9173bc095c',
    decimals: 18,
  },
  USDT: {
    symbol: 'USDT',
    name: 'Binance-Peg BSC-USD',
    address: '0x55d398326f99059ff775485246999027b3197955',
    decimals: 18,
  },
  CAKE: {
    symbol: 'CAKE',
    name: 'PancakeSwap Token',
    address: '0x0e09fabb73bd3ade0a17ecc321fd13a19e81ce82',
    decimals: 18,
  },
} as const satisfies Record<string, TokenConfig>;

export const PANCAKE_V2_ROUTER: Address = '0x10ed43c718714eb63d5aa57b78b54704e256024e';
export const PANCAKE_V2_FACTORY: Address = '0xca143ce32fe78f1f7019d7d551a6402fc5350c73';
