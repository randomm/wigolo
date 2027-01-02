// fork: loopback is reachable only when the requested URL itself names it (refuseLoopback).
import { describe, it, expect } from 'vitest';
import { guardFetchUrl, guardResolvedHost, namesLoopback, SSRF_CODES, type LookupAll } from '../../../src/watch/ssrf.js';

describe('namesLoopback', () => {
  it.each([
    'http://localhost:3000/',
    'http://app.localhost/',
    'http://127.0.0.1:8080/',
    'http://127.1/',
    'http://[::1]/',
    'http://[::ffff:127.0.0.1]/',
  ])('is true for %s', (u) => {
    expect(namesLoopback(u)).toBe(true);
  });

  it.each(['https://example.com/', 'http://10.0.0.5/', 'http://169.254.169.254/', 'not a url'])('is false for %s', (u) => {
    expect(namesLoopback(u)).toBe(false);
  });
});

describe('guardFetchUrl refuseLoopback', () => {
  it.each(['http://127.0.0.1/', 'http://localhost/', 'http://x.localhost/', 'http://[::1]/'])(
    'refuses %s when the caller did not ask for loopback',
    (u) => {
      const r = guardFetchUrl(u, 'redirect location', { refuseLoopback: true });
      expect(r.ok).toBe(false);
      if (!r.ok) expect(r.code).toBe(SSRF_CODES.PRIVATE_TARGET);
    },
  );

  it('still allows loopback when the option is off (the local-dev promise)', () => {
    expect(guardFetchUrl('http://127.0.0.1:3000/', 'url').ok).toBe(true);
    expect(guardFetchUrl('http://localhost:3000/', 'url', { refuseLoopback: false }).ok).toBe(true);
  });

  it('does not refuse a public address', () => {
    expect(guardFetchUrl('https://example.com/', 'redirect location', { refuseLoopback: true }).ok).toBe(true);
  });
});

describe('guardResolvedHost refuseLoopback', () => {
  const lookupTo = (address: string): LookupAll => (_h, _o, cb) => cb(null, [{ address, family: 4 }]);

  it('refuses a name that resolves to 127.0.0.1 when the caller did not ask for loopback', async () => {
    const r = await guardResolvedHost('public.example', 'target url', { lookup: lookupTo('127.0.0.1'), refuseLoopback: true });
    expect(r.ok).toBe(false);
  });

  it('keeps the loopback answer when the caller did ask for it', async () => {
    const r = await guardResolvedHost('dev.example', 'target url', { lookup: lookupTo('127.0.0.1') });
    expect(r.ok).toBe(true);
  });
});

describe('a trailing dot does not hide a local name', () => {
  it('treats localhost. as localhost', () => {
    expect(namesLoopback('http://localhost.:3000/')).toBe(true);
    expect(guardFetchUrl('http://localhost./', 'x', { refuseLoopback: true }).ok).toBe(false);
    expect(guardFetchUrl('http://metadata.google.internal./', 'x').ok).toBe(false);
  });
});
