import type { createBrowserNymlane, RunEvent } from './sdk.js';

type Client = ReturnType<typeof createBrowserNymlane>;

const DEADLINE_MS = 35_000;
// Cold setups through a prefetched topology measured 7-10 s, so a route still pending at
// 12 s is in the slow tail. Only then does a second, fully separate client start.
const HEDGE_MS = 12_000;
const MAX_ROUTES = 3;
const MAX_PARALLEL = 2;

/**
 * Opens private routes, each in its own same-origin frame with its own Nym client, keys and
 * worker. A route that fails is replaced at once and a slow one is hedged, at most two at a
 * time. Only the first route to connect is returned, so only it ever sees an address.
 */
export function privateRoute(onEvent: (event: RunEvent) => void, routeHistory: object[]) {
  let frames: HTMLIFrameElement[] = [];
  let pending: Promise<Client> | undefined;
  let client: Client | undefined;
  let generation = 0;
  // Only the route handed back ever forwards events; a losing route never runs a flow.
  const winners = new WeakSet<Client>();

  function resetRoute() {
    generation++;
    client = undefined;
    pending = undefined;
    for (const f of frames) f.remove();
    frames = [];
  }

  function open(gen: number): Promise<{ frame: HTMLIFrameElement; client: Client }> {
    const frame = document.createElement('iframe');
    frame.hidden = true;
    frame.title = 'Private connection';
    frames.push(frame);
    const start = performance.now();
    const ready = (async () => {
      await new Promise<void>((resolve, reject) => {
        frame.onload = () => resolve();
        frame.onerror = () => reject(new Error('Could not load the private route.'));
        frame.src = './wallet-route.html';
        document.body.append(frame);
      });
      const child = frame.contentWindow as (Window & { createBrowserNymlane?: typeof createBrowserNymlane }) | null;
      if (!child?.createBrowserNymlane || gen !== generation) throw new Error('Could not load the private route.');
      const routeClient = child.createBrowserNymlane((event) => {
        if (winners.has(routeClient)) onEvent(event);
      });
      await routeClient.connect({ verifyWithBalance: true });
      return { frame, client: routeClient };
    })();
    ready.then(
      () => routeHistory.push({ connected: true, setupMs: Math.round(performance.now() - start) }),
      () => {
        routeHistory.push({ connected: false, setupMs: Math.round(performance.now() - start) });
        // A failed client cannot be set up again in the same document.
        frame.remove();
        frames = frames.filter((f) => f !== frame);
      },
    );
    return ready;
  }

  function race(): Promise<Client> {
    const gen = generation;
    return new Promise<Client>((resolve, reject) => {
      let opened = 0;
      let running = 0;
      let settled = false;
      let lastError: unknown;
      const timers: number[] = [];
      const finish = (ok: { frame: HTMLIFrameElement; client: Client } | undefined, error?: unknown) => {
        if (settled) return;
        settled = true;
        for (const t of timers) clearTimeout(t);
        if (gen !== generation) return reject(new Error('Private route was reset.'));
        if (ok) {
          client = ok.client;
          winners.add(ok.client);
          // Close every other route before the winner is handed back.
          for (const f of frames) if (f !== ok.frame) f.remove();
          frames = [ok.frame];
          resolve(ok.client);
        } else {
          resetRoute();
          reject(error instanceof Error ? error : new Error(String(error ?? 'Private route failed.')));
        }
      };
      const launch = () => {
        if (settled || gen !== generation || opened >= MAX_ROUTES || running >= MAX_PARALLEL) return;
        opened++;
        running++;
        open(gen).then(
          (c) => finish(c),
          (error) => {
            running--;
            lastError = error;
            if (settled) return;
            if (opened < MAX_ROUTES) launch();
            else if (running === 0) finish(undefined, lastError);
          },
        );
      };
      launch();
      timers.push(window.setTimeout(launch, HEDGE_MS));
      timers.push(window.setTimeout(() => finish(undefined, new Error('Private route timed out.')), DEADLINE_MS));
    });
  }

  async function connect(): Promise<Client> {
    if (client) return client;
    if (!pending) {
      const p: Promise<Client> = race().finally(() => { if (pending === p) pending = undefined; });
      pending = p;
    }
    return pending;
  }

  return { connect, reset: resetRoute };
}
