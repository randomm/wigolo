import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { resetConfig } from '../../../src/config.js';
import { SmartRouter, type BrowserPoolInterface, type HttpClient } from '../../../src/fetch/router.js';
import type { BrowserAcquirer } from '../../../src/fetch/browser-acquire.js';

const PAGE = '<html><body><p>' + 'Readable words in a real page. '.repeat(20) + '</p></body></html>';
const SHELL = '<html><body><div id="root"></div></body></html>';
const HOUR = 60 * 60 * 1000;

describe('when a domain moves to the browser', () => {
  const env = process.env;
  let body: string;
  let type: string;
  const http = vi.fn(async (url: string) => ({ url, finalUrl: url, html: body, contentType: type, statusCode: 200, headers: {} }));
  const browser = vi.fn(async (url: string) => ({
    url, finalUrl: url, html: PAGE, contentType: 'text/html', statusCode: 200, method: 'browser' as const, headers: {},
  }));

  beforeEach(() => {
    process.env = { ...env, WIGOLO_TLS_TIER: 'off' };
    resetConfig();
    http.mockClear();
    browser.mockClear();
    type = 'text/html';
    vi.useFakeTimers({ toFake: ['Date'] });
  });
  afterEach(() => {
    vi.useRealTimers();
    process.env = env;
    resetConfig();
  });

  const makeRouter = () => new SmartRouter({
    httpClient: { fetch: http } as unknown as HttpClient,
    browserPool: { fetchWithBrowser: browser } as unknown as BrowserPoolInterface,
    browserAcquirer: { ensureBrowser: async () => 'ready' } as unknown as BrowserAcquirer,
    clearanceStore: { get: () => null, clear: () => {}, getBackoff: () => null, recordBackoff: () => {} },
    pdfProbe: async () => false,
  });

  it.each([
    ['application/json', '[]'],
    ['application/vnd.api+json; charset=utf-8', '{"a":1}'],
    ['text/plain', 'User-agent: *\nDisallow:'],
    ['', '{"ok":true}'],
  ])('a short %s reply does not move it', async (contentType, reply) => {
    type = contentType;
    body = reply;
    const router = makeRouter();
    expect((await router.fetch('https://api.example/v1')).html).toBe(reply);
    expect(browser).not.toHaveBeenCalled();
    expect(router.getDomainStats('api.example')?.preferPlaywright).toBe(false);
  });

  it.each(['text/html', 'text/plain', ''])('an empty HTML shell served as "%s" still does', async (contentType) => {
    type = contentType;
    body = SHELL;
    await makeRouter().fetch('https://app.example/');
    expect(browser).toHaveBeenCalledTimes(1);
  });

  it('tries HTTP first again after an hour', async () => {
    body = SHELL;
    const router = makeRouter();
    await router.fetch('https://app.example/');
    body = PAGE;
    vi.setSystemTime(Date.now() + HOUR - 60_000);
    await router.fetch('https://app.example/');
    expect(http).toHaveBeenCalledTimes(1);

    vi.setSystemTime(Date.now() + 2 * 60_000);
    expect((await router.fetch('https://app.example/')).method).toBe('http');
    expect(http).toHaveBeenCalledTimes(2);
    expect(browser).toHaveBeenCalledTimes(2);
  });

  it('keeps a pre-listed client-rendered site on the browser', async () => {
    body = SHELL;
    const router = makeRouter();
    await router.fetch('https://react.dev/learn');
    vi.setSystemTime(Date.now() + 3 * HOUR);
    await router.fetch('https://react.dev/learn');
    expect(http).not.toHaveBeenCalled();
    expect(browser).toHaveBeenCalledTimes(2);
  });
});
