// fork: a public request may not reach loopback by a name or a redirect. DNS and fetch are stubbed,
// so nothing leaves the machine: the names resolve to fixed addresses and fetch returns canned hops.
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { httpFetch } from '../../../src/fetch/http-client.js';

const dnsAnswers: Record<string, string> = {
  'loop.test': '127.0.0.1',
  'pub.test': '93.184.216.34',
  'pub2.test': '93.184.216.35',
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

function hop(status: number, location?: string): Response {
  return new Response(status === 200 ? '<html>ok</html>' : '', {
    status,
    headers: { 'content-type': 'text/html', ...(location ? { location } : {}) },
  });
}

describe('httpFetch loopback and caller headers', () => {
  let fetchSpy: ReturnType<typeof vi.spyOn>;
  beforeEach(() => {
    fetchSpy = vi.spyOn(globalThis, 'fetch');
  });
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('refuses a public name that resolves to loopback, before any request is sent', async () => {
    fetchSpy.mockResolvedValue(hop(200));
    await expect(httpFetch('http://loop.test/secret', { timeoutMs: 5000 })).rejects.toThrow(/resolves to a blocked address/);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('refuses a public page that redirects to loopback, and never requests the loopback hop', async () => {
    fetchSpy.mockImplementation(async (input) => {
      const url = String(input);
      if (url.startsWith('http://pub.test')) return hop(302, 'http://127.0.0.1:9/secret');
      return hop(200);
    });
    await expect(httpFetch('http://pub.test/start', { timeoutMs: 5000 })).rejects.toThrow(/Redirect blocked/);
    const urls = fetchSpy.mock.calls.map((c) => String(c[0]));
    expect(urls.some((u) => u.includes('127.0.0.1'))).toBe(false);
  });

  it('sends caller headers to the asked origin only, not to another origin after a redirect', async () => {
    fetchSpy.mockImplementation(async (input) => {
      const url = String(input);
      if (url.startsWith('http://pub.test')) return hop(302, 'http://pub2.test/landing');
      return hop(200);
    });
    await httpFetch('http://pub.test/start', { timeoutMs: 5000, headers: { 'X-Workspace': 'acme' } });
    const [first, second] = fetchSpy.mock.calls as unknown as Array<[string, RequestInit]>;
    const headersOf = (init: RequestInit) => Object.fromEntries(Object.entries((init.headers ?? {}) as Record<string, string>).map(([k, v]) => [k.toLowerCase(), v]));
    expect(headersOf(first[1])['x-workspace']).toBe('acme');
    expect(String(second[0])).toContain('pub2.test');
    expect(headersOf(second[1])['x-workspace']).toBeUndefined();
  });

  // fork: an http -> https hop on the same host keeps the caller's headers; a www or apex change does not.
  it('keeps caller headers on a same-host http to https upgrade', async () => {
    fetchSpy.mockImplementation(async (input) => (String(input).startsWith('http://pub.test') ? hop(302, 'https://pub.test/secure') : hop(200)));
    await httpFetch('http://pub.test/start', { timeoutMs: 5000, headers: { Authorization: 'Bearer t' } });
    const second = (fetchSpy.mock.calls[1] as unknown as [string, RequestInit])[1];
    expect(String(fetchSpy.mock.calls[1][0])).toBe('https://pub.test/secure');
    expect(((second.headers ?? {}) as Record<string, string>).Authorization).toBe('Bearer t');
  });

  it('drops caller headers when the host changes (www or apex)', async () => {
    dnsAnswers['www.pub.test'] = '93.184.216.34';
    fetchSpy.mockImplementation(async (input) => (String(input).startsWith('http://pub.test') ? hop(302, 'https://www.pub.test/') : hop(200)));
    await httpFetch('http://pub.test/start', { timeoutMs: 5000, headers: { Authorization: 'Bearer t' } });
    const second = (fetchSpy.mock.calls[1] as unknown as [string, RequestInit])[1];
    expect(((second.headers ?? {}) as Record<string, string>).Authorization).toBeUndefined();
  });
});
