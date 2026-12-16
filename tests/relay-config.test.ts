import { describe, expect, it } from 'vitest';
import { relayEndpoint } from '../src/fast-config.js';

describe('pinned OHTTP destination', () => {
  it.each(['https://relay.example/ohttp', 'http://127.0.0.1:8811/ohttp'])('accepts %s', value => {
    expect(relayEndpoint(value).href).toBe(value);
  });
  it.each(['http://relay.example/ohttp', 'https://relay.example/ohttp?address=x',
    'https://relay.example/a', 'https://x@relay.example/ohttp', 'https://bsc-dataseed.bnbchain.org/ohttp',
    'http://127.0.0.1.evil.example/ohttp', 'file:///ohttp'])('rejects %s', value => {
    expect(() => relayEndpoint(value)).toThrow();
  });
});
