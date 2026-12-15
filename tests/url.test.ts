import { describe, expect, it } from 'vitest';
import { RoutePolicyError } from '../src/core/errors.js';
import { parseHttpsUrl } from '../src/core/url.js';

describe('parseHttpsUrl', () => {
  it('accepts HTTPS URLs and normalizes protocol case', () => {
    const url = parseHttpsUrl('HTTPS://Bsc-Dataseed.bnbchain.org/path?x=1');
    expect(url.protocol).toBe('https:');
    expect(url.hostname).toBe('bsc-dataseed.bnbchain.org');
  });

  it('rejects plain HTTP because the exit gateway could read the payload', () => {
    expect(() => parseHttpsUrl('http://bsc-dataseed.bnbchain.org')).toThrow(RoutePolicyError);
  });

  it('rejects non-HTTP schemes', () => {
    expect(() => parseHttpsUrl('ws://example.com')).toThrow(RoutePolicyError);
    expect(() => parseHttpsUrl('file:///etc/passwd')).toThrow(RoutePolicyError);
  });

  it('rejects credentials embedded in URLs', () => {
    expect(() => parseHttpsUrl('https://user:pass@example.com')).toThrow(RoutePolicyError);
    expect(() => parseHttpsUrl('https://user@example.com')).toThrow(RoutePolicyError);
  });

  it('rejects garbage', () => {
    expect(() => parseHttpsUrl('not a url')).toThrow(RoutePolicyError);
    expect(() => parseHttpsUrl('')).toThrow(RoutePolicyError);
  });
});
