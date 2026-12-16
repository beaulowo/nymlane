/**
 * Opaque OHTTP relay. Forwards POST /ohttp ciphertext to one fixed gateway and nothing else.
 * Run it as a separate process (ideally a separate operator) from the gateway.
 *
 * Env: PORT (default 8787), GATEWAY_URL (required, full URL ending in /ohttp; https unless loopback).
 */
import { serveFetchHandler } from '../src/fast/node-http.js';
import { assertEndpoint } from '../src/fast/protocol.js';
import { createRelayHandler } from '../src/fast/relay.js';

const PORT = Number(process.env.PORT ?? 8787);
const gatewayUrl = process.env.GATEWAY_URL;
if (!gatewayUrl) {
  console.error('GATEWAY_URL is required (for example https://gateway.example/ohttp).');
  process.exit(1);
}
assertEndpoint(gatewayUrl);

const server = serveFetchHandler(createRelayHandler({ gatewayUrl }), PORT);
console.log(`[relay] listening on :${PORT}/ohttp`);

process.on('SIGTERM', () => server.close(() => process.exit(0)));
process.on('SIGINT', () => server.close(() => process.exit(0)));
