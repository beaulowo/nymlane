import { formatEther, getAddress, isAddress, type Address, type Hex } from 'viem';
import { BSC_TESTNET } from '../chains.js';
import { BnbRpcClient } from '../rpc.js';
import type { FlowContext } from '../../core/types.js';

export async function runTestnetBalance(address: Address, ctx: FlowContext) {
  if (!isAddress(address)) throw new Error('Check the testnet address.');
  const rpc = new BnbRpcClient({ transport: ctx.transport, chain: BSC_TESTNET, flowId: 'testnet-balance' });
  const [chain, block, balance] = await rpc.batch<[Hex, Hex, Hex]>([
    { method: 'eth_chainId' },
    { method: 'eth_blockNumber' },
    { method: 'eth_getBalance', params: [getAddress(address), 'latest'] },
  ], 'batch:testnet-balance');
  if (BigInt(chain) !== 97n) throw new Error('Unexpected network. Expected BSC testnet.');
  return {
    chainId: 97, address, blockNumber: BigInt(block).toString(),
    native: { symbol: 'tBNB', raw: BigInt(balance).toString(), formatted: formatEther(BigInt(balance)) },
  };
}
