/**
 * Where the browser build may connect. Shared by the server's Content-Security-Policy
 * header, the page guard and the mixnet worker shim so the three never disagree.
 */

/** HTTPS origins the Nym client needs before the tunnel exists (topology lookup). */
export const NYM_API_ORIGINS = ['https://validator.nymtech.net'] as const;

/**
 * Header policy for the dashboard page. The mixnet worker is a blob: worker, so it
 * inherits this policy: it can reach this site, the Nym API and WebSocket gateways,
 * but no BNB RPC host over HTTPS. Gateways are ordinary Nym nodes on arbitrary hosts,
 * so `wss:` cannot be narrowed further here; the page narrows its own copy to 'self'
 * after the tunnel is up (see tightenPagePolicy).
 */
export function dashboardCsp(page: 'dashboard' | 'wallet' | 'route' = 'dashboard'): string {
  return [
    "default-src 'none'",
    "script-src 'self' 'wasm-unsafe-eval'",
    "worker-src blob:",
    `connect-src 'self' blob: ${NYM_API_ORIGINS.join(' ')} wss:`,
    "style-src 'self'",
    "font-src 'self'",
    "img-src 'self' data:",
    "manifest-src 'self'",
    "base-uri 'none'",
    "form-action 'self'",
    page === 'route' ? "frame-ancestors 'self'" : "frame-ancestors 'none'",
    page === 'wallet' ? "frame-src 'self'" : "frame-src 'none'",
    "object-src 'none'",
  ].join('; ');
}

/** Policy the page adds for itself once the worker exists. Policies intersect, so this only narrows. */
export const PAGE_LOCKDOWN_CSP = "connect-src 'self'";
