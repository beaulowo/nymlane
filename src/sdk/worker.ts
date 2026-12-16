import { parentPort } from 'node:worker_threads';
import { runAgentQuote } from '../bnb/flows/agent-quote.js';
import { runBalanceSync } from '../bnb/flows/balance-sync.js';
import { validateAmount } from '../bnb/inputs.js';
import { ShieldedRuntime } from '../core/runtime.js';
import type { Reply, Request } from './protocol.js';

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
    const result = request.method === 'balance'
      ? await runBalanceSync(request, runtime)
      : await runAgentQuote({ amountBnb: validateAmount(request.amountBnb ?? '1') }, runtime);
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
