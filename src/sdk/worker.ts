import { parentPort } from 'node:worker_threads';
import { CHAINS_BY_KEY } from '../bnb/chains.js';
import { runAgentQuote } from '../bnb/flows/agent-quote.js';
import { runBalanceSync } from '../bnb/flows/balance-sync.js';
import { runOpbnbSync } from '../bnb/flows/opbnb-sync.js';
import { validateAmount } from '../bnb/inputs.js';
import { BnbRpcClient } from '../bnb/rpc.js';
import { ShieldedRuntime } from '../core/runtime.js';
import { assertAllowedSdkRpcMethod, type Reply, type Request, type Result } from './protocol.js';

if (!parentPort) throw new Error('Expected a Nymlane worker');
const reply = (message: Reply) => parentPort!.postMessage(message);
const runtime = new ShieldedRuntime({ onEgress: (event) => reply({ event }) });

parentPort.on('message', async (request: Request & { id: number }) => {
  const { id } = request;
  try {
    if (request.method === 'start') {
      await runtime.start();
      reply({ id, result: undefined });
      return;
    }

    let result: Result;
    switch (request.method) {
      case 'balance':
        result = await runBalanceSync({ address: request.address }, runtime);
        break;
      case 'quote':
        result = await runAgentQuote(
          {
            amountBnb: validateAmount(request.amountBnb ?? '1'),
            ...(request.includeSpotApi !== undefined
              ? { includeSpotApi: request.includeSpotApi }
              : {}),
          },
          runtime,
        );
        break;
      case 'opbnb':
        result = await runOpbnbSync({ address: request.address }, runtime);
        break;
      case 'rpc': {
        const rpcRequest = request.request;
        if (
          !rpcRequest ||
          typeof rpcRequest.chain !== 'string' ||
          !Object.prototype.hasOwnProperty.call(CHAINS_BY_KEY, rpcRequest.chain)
        ) {
          throw new Error(`Unsupported RPC chain: ${String(rpcRequest?.chain)}`);
        }
        assertAllowedSdkRpcMethod(rpcRequest.method);
        if (rpcRequest.params !== undefined && !Array.isArray(rpcRequest.params)) {
          throw new Error(`RPC method ${rpcRequest.method} requires array params`);
        }
        const rpc = new BnbRpcClient({
          transport: runtime.transport,
          chain: CHAINS_BY_KEY[rpcRequest.chain],
          flowId: `sdk-rpc:${rpcRequest.chain}`,
        });
        result = await rpc.call(
          rpcRequest.method,
          rpcRequest.params ?? [],
          `sdk:${rpcRequest.chain}:${rpcRequest.method}`,
        );
        break;
      }
      default:
        throw new Error(
          `Unsupported worker method: ${String((request as { method?: unknown }).method)}`,
        );
    }

    runtime.assertClean();
    if (runtime.blockedAttempts.length) throw new Error('Direct connection attempt blocked');
    reply({ id, result });
  } catch (error) {
    reply({ id, error: error instanceof Error ? error.message : String(error) });
  } finally {
    // SDK callers stream evidence instead of retaining an unbounded history.
    runtime.events.length = 0;
    runtime.monitor.connections.length = 0;
  }
});
