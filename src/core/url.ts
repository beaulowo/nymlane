import { RoutePolicyError } from './errors.js';

/**
 * Every Nymlane flow is HTTPS-only. The Nym exit gateway can read plain HTTP in full,
 * so plain HTTP would defeat the payload protection the product promises.
 */
export function parseHttpsUrl(raw: string): URL {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new RoutePolicyError(`Invalid URL: ${raw.slice(0, 120)}`);
  }
  if (url.protocol !== 'https:') {
    throw new RoutePolicyError(`HTTPS is required, refusing ${url.protocol}//${url.host}`);
  }
  if (url.username || url.password) {
    throw new RoutePolicyError('Credentials embedded in URLs are not allowed');
  }
  return url;
}

export function hostOf(url: URL): string {
  return url.hostname.toLowerCase();
}

/** Path of an incoming request, or null when the request target is not a valid URL (for example `//`). */
export function requestPath(target: string | undefined): string | null {
  try {
    return new URL(target ?? '/', 'http://localhost').pathname;
  } catch {
    return null;
  }
}
