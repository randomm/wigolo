import { createServer, type Server, type ServerResponse } from 'node:http';
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { resetConfig } from '../../src/config.js';
import { initDatabase, closeDatabase } from '../../src/cache/db.js';
import { httpFetch } from '../../src/fetch/http-client.js';
import { SmartRouter, type BrowserPoolInterface } from '../../src/fetch/router.js';
import { handleCrawl } from '../../src/tools/crawl.js';
import type { CrawlOutput } from '../../src/types.js';

const page = (n: string, links = '') => `<html><head><title>${n}</title></head><body><main><h1>Page ${n}</h1><p>`
  + `Words about ${n} for the reader. `.repeat(20) + `</p>${links}</main></body></html>`;

describe('integration: a crawl of a site that limits requests', () => {
  let server: Server;
  let base: string;
  let hits: Map<string, number>;
  let refuse: (path: string, hit: number) => string | undefined;
  const env = process.env;

  beforeEach(async () => {
    process.env = { ...env, WIGOLO_TLS_TIER: 'off', RESPECT_ROBOTS_TXT: 'false', FETCH_TIMEOUT_MS: '1500', WIGOLO_CRAWL_COOLDOWN_MAX_MS: '9000' };
    resetConfig();
    initDatabase(':memory:');
    hits = new Map();
    server = createServer((req, res: ServerResponse) => {
      const path = req.url ?? '/';
      hits.set(path, (hits.get(path) ?? 0) + 1);
      const retryAfter = refuse(path, hits.get(path)!);
      if (retryAfter !== undefined) return void res.writeHead(429, { 'content-type': 'text/plain', 'retry-after': retryAfter }).end('Too many');
      if (path === '/sitemap.xml') {
        return void res.writeHead(200, { 'content-type': 'application/xml' })
          .end(`<urlset>${[1, 2, 3, 4, 5].map((i) => `<url><loc>${base}/p${i}</loc></url>`).join('')}</urlset>`);
      }
      const links = path === '/' ? [1, 2, 3, 4, 5].map((i) => `<a href="/p${i}">p${i}</a>`).join(' ') : '';
      res.writeHead(200, { 'content-type': 'text/html' }).end(page(path, links));
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  });

  afterEach(() => {
    server.close();
    closeDatabase();
    process.env = env;
    resetConfig();
  });

  const crawl = async (strategy: 'bfs' | 'dfs' | 'sitemap', max_pages = 6) => {
    const router = new SmartRouter({
      httpClient: { fetch: (url, options) => httpFetch(url, options) },
      browserPool: {} as BrowserPoolInterface,
      pdfProbe: async () => false,
    });
    return await handleCrawl({ url: `${base}/`, strategy, max_pages, max_depth: 1 }, router) as CrawlOutput;
  };

  it.each([['bfs', 6], ['dfs', 6], ['sitemap', 5]] as const)('%s waits out a short pause and gets every page', async (strategy, count) => {
    refuse = (path, hit) => path === '/p2' && hit === 1 ? '2' : undefined;
    const out = await crawl(strategy);
    expect(out.crawled).toBe(count);
    expect(hits.get('/p2')).toBe(2);
    expect(out.failed_pages).toBeUndefined();
    expect(out.failed).toBeUndefined();
  }, 20_000);

  it.each(['bfs', 'sitemap'] as const)('%s reports the pages it could not get after a long pause', async (strategy) => {
    refuse = (path) => path === '/p2' ? '600' : undefined;
    const out = await crawl(strategy);
    const got = out.pages.map((p) => new URL(p.url).pathname);
    const failed = out.failed_pages!.map((p) => new URL(p.url).pathname);
    expect(got.filter((p) => p !== '/')).toEqual(['/p1']);
    expect(failed).toEqual(['/p2', '/p3', '/p4', '/p5']);
    expect(out.failed).toBe(4);
    for (const f of out.failed_pages!) expect(f).toMatchObject({ http_status: 429, error: expect.stringContaining('limiting requests') });
    expect(hits.get('/p3')).toBeUndefined();
  }, 20_000);

  it('stops asking after three pages in a row are refused, and lists no more than max_pages', async () => {
    refuse = (path) => path === '/' ? undefined : '1';
    const out = await crawl('bfs', 5);
    expect(out.crawled).toBe(1);
    expect(hits.size).toBe(4); // the seed and three pages
    expect(Math.max(...hits.values())).toBeLessThanOrEqual(3);
    expect(out.failed).toBe(4);
    expect(out.failed_pages).toHaveLength(4);
  }, 30_000);

  it('goes on after a page that is refused every time', async () => {
    refuse = (path) => path === '/p2' ? '1' : undefined;
    const out = await crawl('bfs');
    expect(out.crawled).toBe(5);
    expect(out.failed_pages).toEqual([expect.objectContaining({ url: `${base}/p2`, http_status: 429 })]);
  }, 30_000);
});
