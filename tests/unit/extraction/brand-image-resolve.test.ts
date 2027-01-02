// fork: the palette image fetch checks the resolved address of a name and pins the socket to it.
// DNS and fetch are stubbed: no connection is made.
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { defaultImageFetcher } from '../../../src/extraction/brand.js';

const dnsAnswers: Record<string, string> = {
  'img-loop.test': '127.0.0.1',
  'img-lan.test': '10.0.0.7',
  'img-pub.test': '93.184.216.34',
};

vi.mock('node:dns', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:dns')>();
  const lookup = (host: string, opts: unknown, cb?: (...args: unknown[]) => void) => {
    const callback = typeof opts === 'function' ? (opts as (...a: unknown[]) => void) : cb!;
    const address = dnsAnswers[host];
    if (!address) return callback(Object.assign(new Error('ENOTFOUND'), { code: 'ENOTFOUND' }), []);
    return callback(null, [{ address, family: 4 }]);
  };
  return { ...actual, lookup, default: { ...actual, lookup } };
});

describe('defaultImageFetcher resolved-address check', () => {
  let fetchSpy: ReturnType<typeof vi.spyOn>;
  beforeEach(() => {
    fetchSpy = vi.spyOn(globalThis, 'fetch');
  });
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it.each(['http://img-loop.test/logo.png', 'http://img-lan.test/logo.png'])('refuses %s when the name resolves to a blocked address', async (url) => {
    fetchSpy.mockResolvedValue(new Response(new Uint8Array([137, 80, 78, 71]), { status: 200, headers: { 'content-type': 'image/png' } }));
    expect(await defaultImageFetcher(url, { timeoutMs: 5000 } as never)).toBeNull();
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('still fetches a name that resolves to a public address', async () => {
    fetchSpy.mockResolvedValue(new Response(new Uint8Array([137, 80, 78, 71]), { status: 200, headers: { 'content-type': 'image/png' } }));
    const out = await defaultImageFetcher('http://img-pub.test/logo.png', { timeoutMs: 5000 } as never);
    expect(out).not.toBeNull();
    expect(fetchSpy).toHaveBeenCalledTimes(1);
  });
});
