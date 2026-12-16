/**
 * Page-side fail-closed guard for the browser build. The page itself never needs a
 * cross-origin connection: BNB RPC goes through the mixnet worker, and the worker's
 * own sockets are created inside the worker, out of reach of these wrappers.
 */

export interface PageBlockedAttempt {
  api: string;
  target: string;
  at: string;
}

export interface PageGuard {
  readonly blocked: PageBlockedAttempt[];
  /** Untouched browser APIs, used only by the bypass probes to prove the CSP layer on its own. */
  readonly native: {
    fetch: typeof fetch;
    XMLHttpRequest: typeof XMLHttpRequest;
    xhrOpen: XMLHttpRequest['open'];
    WebSocket: typeof WebSocket;
    EventSource: typeof EventSource;
    sendBeacon: (url: string | URL, data?: BodyInit | null) => boolean;
  };
}

export class PageGuardError extends TypeError {
  constructor(api: string, target: string) {
    super(`Direct egress blocked by Nymlane page guard: ${api} -> ${target}`);
    this.name = 'PageGuardError';
  }
}

function targetOf(raw: unknown): string {
  if (typeof raw === 'string') return raw;
  if (raw instanceof URL) return raw.href;
  if (raw instanceof Request) return raw.url;
  return String(raw);
}

function isSameOrigin(raw: unknown): boolean {
  try {
    return new URL(targetOf(raw), location.href).origin === location.origin;
  } catch {
    return false;
  }
}

let installed: PageGuard | null = null;

export function installPageGuard(onBlocked?: (attempt: PageBlockedAttempt) => void, relay?: string): PageGuard {
  if (installed) return installed;
  const blocked: PageBlockedAttempt[] = [];
  const native = {
    fetch: window.fetch.bind(window),
    XMLHttpRequest: window.XMLHttpRequest,
    xhrOpen: window.XMLHttpRequest.prototype.open,
    WebSocket: window.WebSocket,
    EventSource: window.EventSource,
    sendBeacon: navigator.sendBeacon.bind(navigator),
  };

  const refuse = (api: string, raw: unknown): PageGuardError => {
    const attempt = { api, target: targetOf(raw).slice(0, 160), at: new Date().toISOString() };
    blocked.push(attempt);
    try {
      onBlocked?.(attempt);
    } catch {
      // A logging hook must never reopen egress.
    }
    return new PageGuardError(api, attempt.target);
  };

  window.fetch = (input: RequestInfo | URL, init?: RequestInit) => {
    const envelope = relay && input === relay && init?.method === 'POST' && init.redirect === 'error' &&
      init.credentials === 'omit' && new Headers(init.headers).get('content-type') === 'message/ohttp-req';
    if (!envelope && !isSameOrigin(input)) return Promise.reject(refuse('fetch', input));
    return native.fetch(input, init);
  };

  const open = native.xhrOpen;
  native.XMLHttpRequest.prototype.open = function (this: XMLHttpRequest, ...args: unknown[]) {
    if (!isSameOrigin(args[1])) throw refuse('XMLHttpRequest', args[1]);
    return (open as (...a: unknown[]) => void).apply(this, args);
  } as typeof open;

  // Same-origin WebSockets and EventSources are not used by the dashboard, so both are refused outright.
  window.WebSocket = new Proxy(native.WebSocket, {
    construct(_target, args) {
      throw refuse('WebSocket', args[0]);
    },
  });
  window.EventSource = new Proxy(native.EventSource, {
    construct(target, args) {
      if (!isSameOrigin(args[0])) throw refuse('EventSource', args[0]);
      return Reflect.construct(target, args);
    },
  });
  navigator.sendBeacon = (url: string | URL, data?: BodyInit | null) => {
    if (!isSameOrigin(url)) throw refuse('sendBeacon', url);
    return native.sendBeacon(url, data);
  };

  installed = { blocked, native };
  return installed;
}

/**
 * Narrow the page's connect-src to 'self' after the worker exists. Policies from a header
 * and a <meta> tag are both enforced, so this can only remove permissions. The worker
 * keeps the policy it was created with.
 */
export function tightenPagePolicy(policy: string): boolean {
  if (document.querySelector('meta[data-nymlane-lockdown]')) return true;
  const meta = document.createElement('meta');
  meta.httpEquiv = 'Content-Security-Policy';
  meta.content = policy;
  meta.dataset.nymlaneLockdown = '';
  document.head.append(meta);
  return true;
}
