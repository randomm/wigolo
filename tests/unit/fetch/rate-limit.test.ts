import { createServer, type Server, type ServerResponse } from 'node:http';
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { resetConfig } from '../../../src/config.js';
import { initDatabase, closeDatabase } from '../../../src/cache/db.js';
import { getBackoff, getCachedContent, recordBackoff } from '../../../src/cache/store.js';
import { httpFetch } from '../../../src/fetch/http-client.js';
import { SmartRouter, type BrowserPoolInterface, type TlsFetcher } from '../../../src/fetch/router.js';
import type { BrowserAcquirer } from '../../../src/fetch/browser-acquire.js';
import { handleFetch } from '../../../src/tools/fetch.js';
import { handleExtract } from '../../../src/tools/extract.js';
import { handleCache } from '../../../src/tools/cache.js';
import type { RawFetchResult } from '../../../src/types.js';

const PAGE = '<html><body><article><h1>Page</h1><p>' + 'Readable words in a real page. '.repeat(20) + '</p></article></body></html>';
// A styled "slow down" page: mostly markup, no vendor's challenge marker in it.
const STYLED_429 = '<html><head><style>' + '.a{color:#fff;padding:1px}'.repeat(80) + '</style></head><body><p>Slow down</p></body></html>';

describe('HTTP 429 is a rate limit, not a failure of the host or a bot wall', () => {
  let server: Server;
  let url: string;
  let hits: number;
  let respond: (res: ServerResponse, hit: number) => void;
  const env = process.env;
  const browser = vi.fn<(url: string) => Promise<RawFetchResult>>();

  beforeEach(async () => {
    process.env = { ...env, WIGOLO_TLS_TIER: 'off', FETCH_TIMEOUT_MS: '3000' };
    resetConfig();
    initDatabase(':memory:');
    browser.mockReset();
    hits = 0;
    server = createServer((_req, res) => respond(res, ++hits));
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    url = `http://127.0.0.1:${(server.address() as { port: number }).port}/p`;
  });

  afterEach(() => {
    server.close();
    closeDatabase();
    process.env = env;
    resetConfig();
  });

  const limited = (retryAfter?: string) => (res: ServerResponse) => {
    res.writeHead(429, { 'content-type': 'text/html', ...(retryAfter ? { 'retry-after': retryAfter } : {}) }).end('Too many');
  };
  const makeRouter = (tlsFetcher?: TlsFetcher) => new SmartRouter({
    httpClient: { fetch: (u, options) => httpFetch(u, options) },
    browserPool: { fetchWithBrowser: browser } as unknown as BrowserPoolInterface,
    browserAcquirer: { ensureBrowser: async () => 'ready' } as unknown as BrowserAcquirer,
    pdfProbe: async () => false,
    ...(tlsFetcher ? { tlsFetcher } : {}),
  });

  it('asks once, says how long to wait, and leaves the host alone until then', async () => {
    respond = limited('120');
    const router = makeRouter();
    const first = await handleFetch({ url }, router);
    expect(first).toMatchObject({ ok: false, error: 'http_429', http_status: 429 });
    expect(!first.ok && first.hint).toContain('120 seconds');
    expect(hits).toBe(1);

    for (let i = 0; i < 4; i++) {
      const again = await handleFetch({ url }, router);
      expect(again).toMatchObject({ ok: false, error: 'http_429' });
      expect(!again.ok && again.hint).toMatch(/1[12]\d seconds/);
    }
    expect(hits).toBe(1);
    expect(browser).not.toHaveBeenCalled();
    expect(router.getDomainStats('127.0.0.1')).toMatchObject({ failureCount: 0, preferPlaywright: false });
  });

  it('gives a wait when the site named none', async () => {
    respond = limited();
    const r = await handleFetch({ url }, makeRouter());
    expect(!r.ok && r.hint).toContain('5 seconds');
    expect(hits).toBe(1);
  });

  it('parks a host that named no wait for longer after each refusal, and for as long as it says', async () => {
    respond = limited();
    const router = makeRouter();
    for (const seconds of [5, 10, 20]) {
      const r = await handleFetch({ url }, router);
      expect(!r.ok && r.hint).toContain(`Wait ${seconds} seconds`);
      expect(Math.round((getBackoff('127.0.0.1')! - Date.now()) / 1000)).toBe(seconds);
      recordBackoff('127.0.0.1', Date.now() - 1);
    }
    respond = (res, hit) => hit === 4 ? res.writeHead(200, { 'content-type': 'text/html' }).end(PAGE) : limited()(res);
    expect((await handleFetch({ url }, router)).ok).toBe(true);
    const r = await handleFetch({ url: `${url}2` }, router);
    expect(!r.ok && r.hint).toContain('Wait 5 seconds');
  });

  it('counts several refusals at once as one', async () => {
    respond = limited();
    const router = makeRouter();
    await Promise.all([1, 2, 3, 4].map((i) => handleFetch({ url: `${url}${i}` }, router)));
    expect(getBackoff('127.0.0.1')! - Date.now()).toBeLessThanOrEqual(5000);
  });

  it('waits out a short pause before asking a parked host', async () => {
    respond = (res) => res.writeHead(200, { 'content-type': 'text/html' }).end(PAGE);
    recordBackoff('127.0.0.1', Date.now() + 600);
    const results = await Promise.all([1, 2, 3].map((i) => handleFetch({ url: `${url}${i}` }, makeRouter())));
    expect(results.map((r) => r.ok)).toEqual([true, true, true]);
    recordBackoff('127.0.0.1', Date.now() + 600);
    expect((await makeRouter().fetch(url)).statusCode).toBe(429); // search has no time to wait
  });

  it.each(['default', 'stealth'] as const)('takes the time waited off the time limit of the request (%s)', async (mode) => {
    const limits: Array<number | undefined> = [];
    const router = new SmartRouter({
      httpClient: { fetch: async (u, o) => {
        limits.push(o?.timeoutMs);
        return { url: u, finalUrl: u, html: PAGE, contentType: 'text/html', statusCode: 200, headers: {} };
      } },
      browserPool: { fetchWithBrowser: browser } as unknown as BrowserPoolInterface,
      // Stealth goes on to the browser with a thin page: never to a real one here.
      browserAcquirer: { ensureBrowser: async () => 'unavailable' } as unknown as BrowserAcquirer,
      pdfProbe: async () => false,
    });
    recordBackoff('127.0.0.1', Date.now() + 600);
    await router.fetch(url, { mode, waitForHost: true });
    expect(limits[0]).toBeGreaterThan(1500);
    expect(limits[0]).toBeLessThanOrEqual(2400);
    recordBackoff('127.0.0.1', Date.now() + 2500); // leaves too little of the 3 s
    const start = Date.now();
    expect(await router.fetch(url, { mode, waitForHost: true })).toMatchObject({ statusCode: 429 });
    expect(Date.now() - start).toBeLessThan(500);
    expect(limits).toHaveLength(1);
  });

  it('asks once more, after a pause, when the site named none', async () => {
    process.env.FETCH_TIMEOUT_MS = '10000';
    resetConfig();
    respond = (res, hit) => hit === 1 ? limited()(res) : res.writeHead(200, { 'content-type': 'text/html' }).end(PAGE);
    expect((await handleFetch({ url }, makeRouter())).ok).toBe(true);
    expect(hits).toBe(2);
  }, 15_000);

  it('parks the host for an unusable Retry-After and names a usable wait', async () => {
    respond = limited('9'.repeat(400));
    const r = await handleFetch({ url }, makeRouter());
    expect(!r.ok && r.hint).toContain('Wait 5 seconds');
    expect(getBackoff('127.0.0.1')).toBeGreaterThan(Date.now());
  });

  it.each([
    ['https://site.example/p', 'https://www.site.example/p', true],
    ['https://www.site.example/p', 'https://site.example/p', true],
    ['https://short.example/p', 'https://site.example/p', false],
  ])('a 429 for %s from %s parks the host that was asked: %s', async (asked, final, parked) => {
    const router = new SmartRouter({
      httpClient: { fetch: async () => ({ url: asked, finalUrl: final, html: 'Too many', contentType: 'text/plain', statusCode: 429, headers: { 'retry-after': '90' } }) },
      browserPool: { fetchWithBrowser: browser } as unknown as BrowserPoolInterface,
      pdfProbe: async () => false,
    });
    await router.fetch(asked);
    expect(getBackoff(new URL(final).hostname)).toBeGreaterThan(Date.now());
    expect(getBackoff(new URL(asked).hostname) !== null).toBe(parked);
  });

  it('labels a 429 from the direct retry behind a proxy', async () => {
    Object.assign(process.env, { USE_PROXY: 'true', PROXY_URL: 'http://127.0.0.1:9', WIGOLO_PROXY_BYPASS_ON_CHALLENGE: 'true' });
    resetConfig();
    respond = limited();
    browser.mockImplementation(async (u) => ({
      url: u, finalUrl: u, html: STYLED_429, contentType: 'text/html', statusCode: 429, method: 'browser',
      headers: browser.mock.calls.length === 1 ? { 'cf-mitigated': 'challenge' } : { 'retry-after': '90' },
    }));
    const r = await handleFetch({ url, render_js: 'always' }, makeRouter());
    expect(browser).toHaveBeenCalledTimes(2);
    expect(r).toMatchObject({ ok: false, error: 'http_429' });
    expect(getBackoff('127.0.0.1')).toBeGreaterThan(Date.now() + 80_000);
  });

  it('waits out a Retry-After that fits the time budget, then reads the page', async () => {
    const at: number[] = [];
    respond = (res, hit) => {
      at.push(Date.now());
      if (hit === 1) limited('1')(res);
      else res.writeHead(200, { 'content-type': 'text/html' }).end(PAGE);
    };
    const r = await handleFetch({ url }, makeRouter());
    expect(r.ok && r.data.markdown).toContain('Readable words');
    expect(hits).toBe(2);
    expect(at[1] - at[0]).toBeGreaterThanOrEqual(950);
  });

  it('gives up after one wait when the site still refuses', async () => {
    respond = limited('1');
    expect(await handleFetch({ url }, makeRouter())).toMatchObject({ ok: false, error: 'http_429' });
    expect(hits).toBe(2);
  });

  it('stops waiting when the caller cancels', async () => {
    process.env.FETCH_TIMEOUT_MS = '20000';
    resetConfig();
    respond = limited('10');
    const start = Date.now();
    const router = makeRouter();
    const r = await router.fetch(url, { signal: AbortSignal.timeout(200) });
    expect(r.statusCode).toBe(429);
    expect(Date.now() - start).toBeLessThan(3000);
    expect(router.getDomainStats('127.0.0.1')?.failureCount).toBe(0);
  });

  it('reports a 429 from stealth mode without opening a browser', async () => {
    respond = limited('120');
    expect(await handleFetch({ url, mode: 'stealth' }, makeRouter())).toMatchObject({ ok: false, error: 'http_429' });
    expect(browser).not.toHaveBeenCalled();
  });

  it('labels a 429 seen in the browser as a rate limit when no challenge marker is on the page', async () => {
    respond = limited();
    browser.mockImplementation(async (u) => ({
      url: u, finalUrl: u, html: STYLED_429, contentType: 'text/html', statusCode: 429, method: 'browser',
      headers: { 'retry-after': '90' },
    }));
    const r = await handleFetch({ url, render_js: 'always' }, makeRouter());
    expect(r).toMatchObject({ ok: false, error: 'http_429', http_status: 429 });
    expect(!r.ok && r.hint).toContain('90 seconds');
    expect(getBackoff('127.0.0.1')).toBeGreaterThan(Date.now() + 80_000);
  });

  it('still reports a 429 with a vendor challenge as blocked_by_challenge', async () => {
    respond = limited();
    browser.mockImplementation(async (u) => ({
      url: u, finalUrl: u, html: STYLED_429, contentType: 'text/html', statusCode: 429, method: 'browser',
      headers: { 'cf-mitigated': 'challenge' },
    }));
    expect(await handleFetch({ url, render_js: 'always' }, makeRouter())).toMatchObject({ ok: false, error: 'blocked_by_challenge' });
  });

  it('parks the host after a 429 in the TLS tier', async () => {
    process.env.WIGOLO_TLS_TIER = 'on';
    resetConfig();
    respond = limited();
    const tls = vi.fn(async (u: string) => ({
      url: u, finalUrl: u, html: 'slow down', contentType: 'text/plain', statusCode: 429, headers: { 'retry-after': '70' },
    }));
    const router = makeRouter(tls);
    expect(await handleFetch({ url }, router)).toMatchObject({ ok: false, error: 'http_429' });
    expect(await handleFetch({ url }, router)).toMatchObject({ ok: false, error: 'http_429' });
    expect(tls).toHaveBeenCalledTimes(1);
    expect(hits).toBe(0);
  });

  it('is an error, not page text, for the tools that read pages through the router', async () => {
    respond = (res) => res.writeHead(200, { 'content-type': 'text/html' }).end(PAGE);
    const router = makeRouter();
    await handleFetch({ url }, router);
    const hash = getCachedContent(url)?.contentHash;
    respond = limited('120');
    const checked = await handleCache({ check_changes: true, url_pattern: '*' }, router);
    expect(checked.changes?.[0]).toMatchObject({ changed: false, current_hash: hash });
    expect(checked.changes?.[0].error).toContain('429');
    const extracted = await handleExtract({ url: `${url}2`, mode: 'metadata' }, router);
    expect(extracted.ok).toBe(false);
    expect(!extracted.ok && extracted.error_reason).toContain('429');
  });
});
