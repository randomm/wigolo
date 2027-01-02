// fork: offline checks for the loopback policy in the tiers and search paths that have no other test.
// DNS is stubbed (public.test is public, loop.test resolves to loopback). fetch and the TLS backend are
// stubbed, so nothing leaves the machine. The Playwright cases use a local 127.0.0.1 server.
import { describe, it, expect, vi, beforeAll, afterAll, beforeEach, afterEach } from 'vitest';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';

const dnsAnswers: Record<string, string> = { 'pub.test': '93.184.216.34', 'loop.test': '127.0.0.1' };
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

import { tlsFetch, _setTlsBackendForTests, _resetTlsBackend } from '../../../src/fetch/tls-tier.js';
import { fetchWithPlaywright, closeDaemonBrowser } from '../../../src/fetch/playwright-tier.js';
import { defaultPdfProbe } from '../../../src/fetch/router.js';
import { validateLinks } from '../../../src/search/validator.js';
import { crawlRank } from '../../../src/search/find-similar/crawl-rank.js';
import { Crawler } from '../../../src/crawl/crawler.js';
import { resetConfig } from '../../../src/config.js';

describe('tls tier: a redirect onto loopback is refused; a direct loopback fetch is allowed', () => {
  const seen: string[] = [];
  beforeEach(() => {
    seen.length = 0;
    resetConfig();
    _setTlsBackendForTests({
      fetch: async (url: string) => {
        seen.push(url);
        const redirect = url === 'http://pub.test/start';
        return {
          status: redirect ? 302 : 200,
          url,
          headers: {
            entries: function* () {
              yield [redirect ? 'location' : 'content-type', redirect ? 'http://127.0.0.1:9/secret' : 'text/html'];
            },
          },
          text: async () => 'ok',
        } as never;
      },
    });
  });
  afterEach(() => _resetTlsBackend());

  it('refuses a public page that redirects to loopback, before the loopback hop is sent', async () => {
    await expect(tlsFetch('http://pub.test/start', { timeoutMs: 5000 })).rejects.toThrow(/Redirect blocked/);
    expect(seen.some((u) => u.includes('127.0.0.1'))).toBe(false);
  });

  it('allows a fetch of a loopback address the caller asked for', async () => {
    await tlsFetch('http://127.0.0.1:9/dev', { timeoutMs: 5000 });
    expect(seen).toEqual(['http://127.0.0.1:9/dev']);
  });
});

describe('playwright tier: a name that resolves to loopback is refused; a loopback page the caller asked for loads', () => {
  let server: Server;
  let port = 0;
  beforeAll(async () => {
    server = createServer((_req, res) => {
      res.writeHead(200, { 'Content-Type': 'text/html' });
      res.end('<!doctype html><html><body><p>dev-page</p></body></html>');
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
    port = (server.address() as AddressInfo).port;
  });
  afterAll(async () => {
    server.close();
    await closeDaemonBrowser().catch(() => {});
  });

  it('refuses a public-looking name that resolves to loopback, before navigating', async () => {
    await expect(fetchWithPlaywright(`http://loop.test:${port}/`, { timeoutMs: 15000 })).rejects.toThrow(/resolves to a blocked address/);
  });

  it('loads a loopback page the caller asked for', async () => {
    const out = await fetchWithPlaywright(`http://127.0.0.1:${port}/`, { timeoutMs: 15000 });
    expect(out.text).toContain('dev-page');
  }, 30000);
});

describe('router PDF probe: a loopback hop is refused; a public PDF is probed', () => {
  let fetchSpy: ReturnType<typeof vi.spyOn>;
  beforeEach(() => {
    resetConfig();
    fetchSpy = vi.spyOn(globalThis, 'fetch');
  });
  afterEach(() => vi.restoreAllMocks());

  it('does not send a request to a public name that resolves to loopback', async () => {
    expect(await defaultPdfProbe('http://loop.test/doc.pdf')).toBe(false);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('probes a public name and reports a PDF', async () => {
    fetchSpy.mockResolvedValue(new Response(null, { status: 200, headers: { 'content-type': 'application/pdf' } }));
    expect(await defaultPdfProbe('http://pub.test/doc.pdf')).toBe(true);
    expect(fetchSpy).toHaveBeenCalledTimes(1);
  });
});

describe('search validator: a link that resolves to loopback is dropped; a public link is kept', () => {
  let fetchSpy: ReturnType<typeof vi.spyOn>;
  beforeEach(() => {
    resetConfig();
    fetchSpy = vi.spyOn(globalThis, 'fetch');
  });
  afterEach(() => vi.restoreAllMocks());

  it('drops a link whose name resolves to loopback without sending it a request', async () => {
    const out = await validateLinks([{ url: 'http://loop.test/page' }]);
    expect(out).toEqual([]);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('keeps a public link that answers', async () => {
    fetchSpy.mockResolvedValue(new Response(null, { status: 200 }));
    const out = await validateLinks([{ url: 'http://pub.test/page' }]);
    expect(out.map((r) => r.url)).toEqual(['http://pub.test/page']);
  });
});

describe('crawl-rank: links to loopback are not fetched; public links are', () => {
  it('fetches the public link and never the loopback one', async () => {
    const fetched: string[] = [];
    const router = {
      fetch: async (url: string) => {
        fetched.push(url);
        const html = url === 'http://pub.test/' ? '<a href="http://127.0.0.1:9/secret">s</a><a href="http://pub.test/ok">o</a>' : '<p>x</p>';
        return { statusCode: 200, html, finalUrl: url, contentType: 'text/html', method: 'http' };
      },
    };
    await crawlRank('http://pub.test/', { url: 'http://pub.test/', max_results: 3 } as never, router as never, { maxPages: 3 }).catch(() => undefined);
    expect(fetched.some((u) => u.includes('127.0.0.1'))).toBe(false);
    expect(fetched).toContain('http://pub.test/ok');
  }, 20000);
});

describe('crawler link filter: a link to another origin, loopback included, is not followed', () => {
  const filter = (links: string[], seed: string) =>
    (Object.create(Crawler.prototype) as unknown as { filterLinks: (...a: unknown[]) => string[] })
      .filterLinks(links, seed, new Set(), undefined, undefined, null);

  it('refuses a loopback link from a public seed', () => {
    expect(filter(['http://127.0.0.1:9/secret'], 'http://pub.test')).toEqual([]);
  });

  it('keeps a same-origin link on the public seed', () => {
    expect(filter(['http://pub.test/a'], 'http://pub.test')).toEqual(['http://pub.test/a']);
  });
});
