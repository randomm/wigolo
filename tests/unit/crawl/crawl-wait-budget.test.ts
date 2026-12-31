import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { resetConfig } from '../../../src/config.js';
import { Crawler, type FetchFn } from '../../../src/crawl/crawler.js';

describe('fork: the time a crawl spends on a host that limits requests', () => {
  const env = process.env;
  beforeEach(() => {
    process.env = { ...env, RESPECT_ROBOTS_TXT: 'false', CRAWL_DELAY_MS: '500' };
    resetConfig();
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
    process.env = env;
    resetConfig();
  });

  const run = async (refused: (request: number) => boolean) => {
    let requests = 0;
    const page = (url: string, links: string[] = []) => ({
      url, title: 'T', markdown: 'text', metadata: {}, links, images: [], cached: false,
    });
    const fetchFn: FetchFn = async (url) => {
      if (url.endsWith('/seed')) return page(url, Array.from({ length: 200 }, (_, i) => `https://limited.example/p${i}`));
      return refused(++requests)
        ? { ...page(url), error: 'HTTP 429', http_status: 429, retry_after_seconds: 1 }
        : { ...page(url), http_status: 200 };
    };
    const start = Date.now();
    const done = new Crawler(fetchFn, vi.fn(async () => { throw new Error('none'); }))
      .crawl({ url: 'https://limited.example/seed', strategy: 'bfs', max_depth: 1, max_pages: 100 });
    await vi.runAllTimersAsync();
    return { out: await done, seconds: (Date.now() - start) / 1000 };
  };

  it('counts the slower pace after refusals as waiting', async () => {
    // Two pages are refused, one is read, and so on: never three refused pages in a row.
    const { out, seconds } = await run((n) => n % 7 !== 0);
    expect(seconds).toBeLessThan(180);
    expect(out.crawled + out.failed!).toBeLessThanOrEqual(100);
  });
});
