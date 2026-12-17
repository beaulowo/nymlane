import { custom, type CustomTransport } from 'viem';
import { CHAINS_BY_KEY, type ChainKey } from '../bnb/chains.js';
import { assertAllowedSdkRpcMethod } from './protocol.js';
import type { NymlaneClient } from './index.js';

export { assertAllowedSdkRpcMethod };

export interface NymlaneViemTransportOptions {
  chain?: ChainKey;
}

export function createNymlaneViemTransport(
  client: Pick<NymlaneClient, 'request'>,
  options: NymlaneViemTransportOptions = {},
): CustomTransport {
  const chain: ChainKey = options.chain ?? 'bsc';
  if (!Object.prototype.hasOwnProperty.call(CHAINS_BY_KEY, chain)) {
    throw new Error(`Unsupported RPC chain: ${String(chain)}`);
  }

  return custom(
    {
      async request({ method, params }: { method: string; params?: unknown }) {
        assertAllowedSdkRpcMethod(method);
        if (params !== undefined && !Array.isArray(params)) {
          throw new Error(`RPC method ${method} requires array params`);
        }
        return client.request({
          chain,
          method,
          ...(params !== undefined ? { params } : {}),
        });
      },
    },
    {
      key: `nymlane-${chain}`,
      name: `Nymlane Mixnet (${chain})`,
      retryCount: 0,
    },
  );
}
