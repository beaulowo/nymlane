export function relayEndpoint(value: string) {
  const url = new URL(value);
  const local = url.protocol === 'http:' && ['127.0.0.1', '[::1]', 'localhost'].includes(url.hostname);
  if ((!local && url.protocol !== 'https:') || url.username || url.password || url.pathname !== '/ohttp' ||
      url.search || url.hash || url.hostname.endsWith('.bnbchain.org')) {
    throw new Error('Use a dedicated HTTPS relay endpoint ending in /ohttp, or HTTP on loopback.');
  }
  return url;
}
