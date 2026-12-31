import { createServer, type Server } from 'node:http';
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { resetConfig } from '../../src/config.js';
import { initDatabase, closeDatabase } from '../../src/cache/db.js';
import { cacheContent, getCachedContent } from '../../src/cache/store.js';
import { httpFetch } from '../../src/fetch/http-client.js';
import { SmartRouter, type BrowserPoolInterface } from '../../src/fetch/router.js';
import { handleFetch } from '../../src/tools/fetch.js';

const page = (body: string) => `<html><head><title>Example site</title></head><body>${body}</body></html>`;
const LONG = page('<main><h1>This page has moved</h1><p>' + 'The handbook now lives in the new library. '.repeat(12) + '</p></main>');

describe('integration: HTML error pages', () => {
  let server: Server;
  let base: string;
  let hits: number;
  let cjk = '';
  const env = process.env;

  beforeEach(async () => {
    process.env = { ...env, WIGOLO_TLS_TIER: 'off', FETCH_MAX_RETRIES: '0' };
    resetConfig();
    initDatabase(':memory:');
    hits = 0;
    server = createServer((req, res) => {
      hits++;
      const [, status, kind] = (req.url ?? '').split('/');
      const json = kind === 'json';
      res.writeHead(Number(status), { 'content-type': json ? 'application/problem+json' : 'text/html; charset=utf-8' });
      res.end(json ? '{"title":"gone_x"}' : kind === 'long' ? LONG
        : kind === 'link' ? page('<main><h1>Not found</h1><p>Moved to <a href="https://new.example/guide">the new guide</a>.</p></main>')
        : kind?.startsWith('cjk') ? page(`<main><h1>404</h1><p>${cjk}</p></main>`) : page(`<center><h1>${status} Sorry</h1></center>`));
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

  const router = () => new SmartRouter({
    httpClient: { fetch: (url, options) => httpFetch(url, options) },
    browserPool: {} as BrowserPoolInterface,
    pdfProbe: async () => false,
  });

  it.each([
    [404, /address.*search/i],
    [410, /address.*search/i],
    [403, /refuses.*another source/i],
    [401, /private.*login/i],
    [500, /later.*another source/i],
  ])('a near-empty %i page is an error with a next step', async (status, hint) => {
    const url = `${base}/${status}`;
    const r = await handleFetch({ url }, router());
    expect(r).toMatchObject({ ok: false, error: `http_${status}`, http_status: status, stage: 'fetch' });
    if (r.ok) return;
    expect(r.hint).toMatch(hint);
    expect(r.error_reason).toContain(`HTTP ${status}`);
    expect(r.error_reason).toContain('Sorry');
    expect(getCachedContent(url)).toBeNull();
  });

  it('a long error page keeps its text and carries the status, also from the cache', async () => {
    const url = `${base}/404/long`;
    for (const cached of [false, true]) {
      const r = await handleFetch({ url }, router());
      expect(r).toMatchObject({ ok: true, data: { cached, http_status: 404 } });
      expect(r.ok && r.data.markdown).toContain('new library');
    }
  });

  it('a short page with a 2xx status is still a page', async () => {
    const browserless = await handleFetch({ url: `${base}/200`, render_js: 'never' }, router());
    expect(browserless).toMatchObject({ ok: true, data: { http_status: 200 } });
  });

  it('a Chinese, Japanese or Korean error page of a few sentences stays a page', async () => {
    const texts = [
      '您访问的页面已经搬到新的地址。请使用上方的搜索框查找文档，或者返回首页查看最新的目录。如果问题仍然存在，请联系管理员并附上当前网址。',
      'このページは移動しました。新しい資料は図書館の一覧にあります。検索欄に題名を入れるか、表紙に戻って目次をご覧ください。',
      '이 문서는 새 주소로 옮겨졌습니다. 위의 검색창에서 제목을 찾거나 첫 화면으로 돌아가 전체 목록을 확인해 주시기 바랍니다. 문제가 계속되면 알려 주세요.',
    ];
    for (const [i, text] of texts.entries()) {
      cjk = text;
      expect(await handleFetch({ url: `${base}/404/cjk${i}` }, router())).toMatchObject({ ok: true, data: { http_status: 404 } });
    }
    cjk = '页面不存在';
    expect(await handleFetch({ url: `${base}/404/cjk9` }, router())).toMatchObject({ ok: false, error: 'http_404' });
  });

  it('a useful link on a near-empty error page is in the reason', async () => {
    const r = await handleFetch({ url: `${base}/404/link` }, router());
    expect(r).toMatchObject({ ok: false, error: 'http_404' });
    expect(!r.ok && r.error_reason).toContain('Moved to');
    expect(!r.ok && r.error_reason).toContain('https://new.example/guide');
    expect(!r.ok && r.error_reason.length).toBeLessThan(500);
  });

  it('a JSON error reply with any +json type is an error too', async () => {
    const r = await handleFetch({ url: `${base}/404/json` }, router());
    expect(r).toMatchObject({ ok: false, error: 'http_404' });
    expect(!r.ok && r.error_reason).toContain('gone_x');
  });

  it('a near-empty error page cached earlier is not served as a page', async () => {
    const url = `${base}/404/long`;
    const html = page('<h1>Not found</h1>');
    const seed = () => cacheContent(
      { url, finalUrl: url, html, contentType: 'text/html', statusCode: 404, method: 'http', headers: {} },
      { title: '', markdown: '# Not found', metadata: {}, links: [], images: [], extractor: 'defuddle' },
    );
    seed();
    expect(await handleFetch({ url, mode: 'cache' }, router())).toMatchObject({ ok: false, error: 'http_404' });
    expect(hits).toBe(0);
    expect(await handleFetch({ url }, router())).toMatchObject({ ok: true, data: { cached: false } });
    expect(hits).toBe(1);
  });

  it('a requested screenshot of an error page is still returned', async () => {
    const shot = {
      fetch: async (url: string) => ({
        url, finalUrl: url, html: page('<h1>Not found</h1>'), contentType: 'text/html', statusCode: 404,
        method: 'browser' as const, headers: {}, screenshot: 'aGk=',
      }),
    } as unknown as SmartRouter;
    const r = await handleFetch({ url: `${base}/x`, screenshot: true }, shot);
    expect(r).toMatchObject({ ok: true, data: { screenshot: 'aGk=', http_status: 404 } });
  });
});
