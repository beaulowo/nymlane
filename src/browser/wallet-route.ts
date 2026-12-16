import { privateRoute } from './connection.js';
import type { RunEvent } from './sdk.js';

// A stalled first RPC used to cost the entire 18 s timeout PLUS a new tunnel.
// Prepare a spare only in the slow tail. The existing retry loop still owns
// all reads. No address or RPC is ever passed to a speculative connection.
const routeFailed = (error: unknown) => /mixnet request failed|tunnel|reload the page|timed out/i.test(String(error));

export function walletRoute(onEvent: (event: RunEvent) => void, history: object[]) {
  const create = () => privateRoute(onEvent, history);
  let active = create();
  let spare: ReturnType<typeof create> | undefined;
  let first = true;

  // Nothing is signed until the user approves the review. A route that drops
  // before then may open once more. After the review, never resend.
  async function sendTestnet(transfer: Parameters<Awaited<ReturnType<typeof active.connect>>['sendTestnet']>[0]) {
    let reviewed = false;
    const confirm: typeof transfer.confirm = review => { reviewed = true; return transfer.confirm(review); };
    try {
      return await (await active.connect()).sendTestnet({ ...transfer, confirm });
    } catch (error) {
      if (reviewed || !routeFailed(error)) throw error;
      reset();
      return (await active.connect()).sendTestnet({ ...transfer, confirm });
    }
  }

  async function connect() {
    const client = await active.connect();
    if (!first) return { ...client, sendTestnet };
    return {
      ...client,
      sendTestnet,
      async getTestnetBalance(address: Parameters<typeof client.getTestnetBalance>[0]) {
        if (!first) return client.getTestnetBalance(address);
        first = false;
        let timer: ReturnType<typeof setTimeout>;
        const deadline = new Promise<never>((_, reject) => {
          timer = setTimeout(() => {
            const candidate = spare = create();
            void candidate.connect().then(() => {
              if (spare !== candidate) return;
              // Allow an unusually slow but working first read to finish.
              timer = setTimeout(() => {
                if (spare === candidate) reject(new Error('First mixnet balance timed out.'));
              }, Math.max(0, 14_000 - (performance.now() - start)));
            }, () => {
              if (spare === candidate) spare = undefined;
              candidate.reset();
            });
          }, 9_000);
        });
        const start = performance.now();
        try {
          const data = await Promise.race([client.getTestnetBalance(address), deadline]);
          spare?.reset();
          spare = undefined;
          return data;
        } catch (error) {
          if (!routeFailed(error)) {
            spare?.reset();
            spare = undefined;
          }
          throw error;
        } finally {
          clearTimeout(timer!);
        }
      },
    };
  }

  function reset() {
    active.reset();
    active = spare ?? create();
    spare = undefined;
  }
  return { connect, reset };
}
