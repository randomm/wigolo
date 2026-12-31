import { createServer, type Server } from 'node:http';
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { resetConfig } from '../../src/config.js';
import { initDatabase, closeDatabase, getDatabase } from '../../src/cache/db.js';
import { getCachedContent } from '../../src/cache/store.js';
import { applyMigrations } from '../../src/cache/migrations/runner.js';
import { httpFetch } from '../../src/fetch/http-client.js';
import { SmartRouter, type BrowserPoolInterface } from '../../src/fetch/router.js';
import { handleFetch } from '../../src/tools/fetch.js';
import { handleExtract } from '../../src/tools/extract.js';
import { handleCrawl } from '../../src/tools/crawl.js';
import type { FetchInput, FetchOutput } from '../../src/types.js';

const MARKER = '\n\n[... content truncated]';
const PYTHON = Array.from({ length: 400 }, (_, i) => `def fn_${i}(a, b):\n    return [a, "\\_${i}"]\n`).join('\n');
const README = '# My_tool\n\nIntro.\n\n## Install\n\n- a_b\n- [guide](docs/g.md)\n\n## Use\n\n' + 'Run it with care. '.repeat(20) + '\n';

// The whole path for text bodies: a local origin, the HTTP tier, the router,
// the extractor, the cache and the tools on top.
describe('integration: machine-readable bodies', () => {
  let server: Server;
  let base: string;
  let json: string;
  let type: string;
  const env = process.env;
  const browser = vi.fn(async () => { throw new Error('no browser expected'); });

  beforeEach(async () => {
    process.env = { ...env, WIGOLO_TLS_TIER: 'off', RESPECT_ROBOTS_TXT: 'false' };
    resetConfig();
    initDatabase(':memory:');
    browser.mockClear();
    json = JSON.stringify({ rows: [{ a_b: 1, link: 'https://x.example/?q=1&copy=2' }], pad: 'word '.repeat(60) });
    type = 'application/json';
    server = createServer((req, res) => {
      if (req.url === '/tool.py') res.writeHead(200, { 'content-type': 'text/plain; charset=utf-8' }).end(PYTHON);
      else if (req.url === '/README.md') res.writeHead(200, { 'content-type': 'text/markdown' }).end(README);
      else res.writeHead(200, type ? { 'content-type': type } : {}).end(json);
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
    browserPool: { fetchWithBrowser: browser } as unknown as BrowserPoolInterface,
    pdfProbe: async () => false,
  });
  const fetchPage = async (input: FetchInput): Promise<FetchOutput> => {
    const r = await handleFetch(input, router());
    if (!r.ok) throw new Error(r.error_reason);
    return r.data;
  };

  it('returns JSON intact, live and from the cache', async () => {
    const url = `${base}/api`;
    const live = await fetchPage({ url });
    expect(live.markdown).toBe('```json\n' + json + '\n```');
    const cached = await fetchPage({ url });
    expect(cached.cached).toBe(true);
    expect(cached.markdown).toBe(live.markdown);
    expect(cached.content_hash).toBe(live.content_hash);
    expect(getCachedContent(url)?.extractorUsed).toBe('raw');
  });

  it.each([false, true])('reassembles a long source file from resumed windows (cached: %s)', async (fromCache) => {
    const url = `${base}/tool.py`;
    if (fromCache) await fetchPage({ url });
    let text = '';
    let start: number | undefined = 0;
    let calls = 0;
    while (start !== undefined && calls++ < 50) {
      const page: FetchOutput = await fetchPage({ url, start_index: start, max_tokens_out: 1500, force_refresh: !fromCache });
      start = page.next_start_index;
      text += start === undefined ? page.markdown : page.markdown.replace(MARKER, '');
    }
    expect(calls).toBeGreaterThan(2);
    expect(text).toBe('```py\n' + PYTHON + '```');
  });

  it('finds a section of a Markdown file, and gives the file its title and evidence', async () => {
    const url = `${base}/README.md`;
    const page = await fetchPage({ url });
    expect(page.markdown).toBe(README);
    expect(page.title).toBe('My_tool');
    expect(page.links).toEqual([`${base}/docs/g.md`]);
    expect(page.evidence?.length).toBeGreaterThan(0);
    const section = await fetchPage({ url, section: 'Install' });
    expect(section.markdown).toBe('## Install\n\n- a_b\n- [guide](docs/g.md)\n');
  });

  it('reports a change in the data and none when it is the same', async () => {
    const url = `${base}/api`;
    await fetchPage({ url });
    expect((await fetchPage({ url, force_refresh: true })).changed).toBeUndefined();
    json = json.replace('"a_b":1', '"a_b":2');
    const next = await fetchPage({ url, force_refresh: true });
    expect(next.changed).toBe(true);
    expect(next.diff_summary).toBeTruthy();
  });

  it('serves crawl and leaves the extract tool reading the original body', async () => {
    const crawl = await handleCrawl({ url: `${base}/README.md`, strategy: 'bfs', max_pages: 1, max_depth: 0 }, router());
    expect((crawl as { pages: Array<{ markdown: string }> }).pages[0].markdown).toContain('- a_b\n- [guide](docs/g.md)');
    json = `<html><body><p>${'word '.repeat(60)}</p><table><tr><th>a_b</th></tr><tr><td>1</td></tr></table></body></html>`;
    type = 'text/plain';
    const r = await handleExtract({ url: `${base}/table`, mode: 'tables' }, router());
    expect(r.ok && r.data.data).toEqual([expect.objectContaining({ headers: ['a_b'], rows: [{ a_b: '1' }] })]);
  });

  it('drops rows the old extractor damaged, once, and keeps HTML rows', async () => {
    const db = getDatabase();
    const add = db.prepare(`INSERT INTO url_cache (url, normalized_url, title, markdown, raw_html, metadata, links, images,
      fetch_method, extractor_used, content_hash, fetched_at, expires_at)
      VALUES (@url, @url, '', @md, @raw, '{}', '[]', '[]', 'http', @used, 'h', '2026-12-01 00:00:00', NULL)`);
    add.run({ url: `${base}/api`, md: '{"a\\_b":1}', raw: '{"a_b":1}', used: 'turndown' });
    add.run({ url: `${base}/page`, md: 'Page', raw: '<!doctype html><html><body>Page</body></html>', used: 'defuddle' });
    add.run({ url: `${base}/doc.pdf`, md: 'Pdf text', raw: '', used: 'turndown' });
    add.run({ url: `${base}/thread`, md: 'Thread', raw: 'thread text', used: 'site-specific' });
    db.prepare("DELETE FROM schema_migrations WHERE name LIKE 'fork-%'").run();

    applyMigrations(db, { vecLoaded: false });

    expect(getCachedContent(`${base}/api`)).toBeNull();
    for (const path of ['page', 'doc.pdf', 'thread']) expect(getCachedContent(`${base}/${path}`)).not.toBeNull();
    expect((await fetchPage({ url: `${base}/api` })).markdown).toBe('```json\n' + json + '\n```');
    applyMigrations(db, { vecLoaded: false });
    expect(getCachedContent(`${base}/api`)).not.toBeNull();
  });
});
