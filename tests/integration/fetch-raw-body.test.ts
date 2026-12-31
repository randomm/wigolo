import { createServer, type Server } from 'node:http';
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { resetConfig } from '../../src/config.js';
import { initDatabase, closeDatabase, getDatabase } from '../../src/cache/db.js';
import { getCachedContent } from '../../src/cache/store.js';
import { applyMigrations } from '../../src/cache/migrations/runner.js';
import { lookupEnrichmentCache } from '../../src/search/enrich-cache.js';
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

  describe('rows the old extractor damaged', () => {
    const addRow = (path: string, raw: string, used: string, md = 'old text') => getDatabase().prepare(`INSERT INTO url_cache
      (url, normalized_url, title, markdown, raw_html, metadata, links, images, fetch_method, extractor_used, content_hash, fetched_at, expires_at)
      VALUES (?, ?, '', ?, ?, '{}', '[]', '[]', 'http', ?, 'h', datetime('now'), NULL)`)
      .run(`${base}/${path}`, `${base}/${path}`, md, raw, used);

    it('are read again by a live fetch and by search enrichment, and are not deleted', async () => {
      addRow('api', '{"a_b":1}', 'turndown', '{"a\\_b":1}');
      expect(getCachedContent(`${base}/api`)).toBeNull();
      expect(lookupEnrichmentCache(`${base}/api`, {})).toBeNull();
      expect(getDatabase().prepare('SELECT count(*) AS n FROM url_cache').get()).toEqual({ n: 1 });
      const live = await fetchPage({ url: `${base}/api` });
      expect(live).toMatchObject({ cached: false, markdown: '```json\n' + json + '\n```' });
      expect((await fetchPage({ url: `${base}/api` })).cached).toBe(true);
    });

    it('are served, with a warning, when only the cache may be read', async () => {
      addRow('tool.py', 'def a_b():\n    pass\n', 'defuddle', 'def a\\_b(): pass');
      const page = await fetchPage({ url: `${base}/tool.py`, mode: 'cache' });
      expect(page).toMatchObject({ cached: true, markdown: 'def a\\_b(): pass' });
      expect(page.warning).toMatch(/line breaks/);
    });

    it('do not include a page this version wrote, whatever it looks like', async () => {
      for (const [contentType, body] of [['text/html', JSON.stringify({ a_b: 'word '.repeat(60) })], ['text/html', 'Plain words '.repeat(30)], ['', 'plain words '.repeat(30)]]) {
        type = contentType;
        json = body;
        const url = `${base}/odd${contentType.length}${body.length}`;
        await fetchPage({ url });
        getDatabase().prepare('UPDATE url_cache SET embedding_model = ? WHERE url = ?').run('m', url);
        expect((await fetchPage({ url })).cached).toBe(true);
        const cacheOnly = await fetchPage({ url, mode: 'cache' });
        expect(cacheOnly.warning).toBeUndefined();
        await fetchPage({ url, force_refresh: true });
        expect((await fetchPage({ url })).cached).toBe(true);
      }
    });

    it('are recognised after the marker column is added to an existing cache', () => {
      const db = getDatabase();
      db.exec('ALTER TABLE url_cache DROP COLUMN fork_raw_bodies');
      db.prepare("DELETE FROM schema_migrations WHERE name = 'fork-001-raw-bodies-marker'").run();
      addRow('api', '{"a_b":1}', 'turndown');
      applyMigrations(db, { vecLoaded: false });
      applyMigrations(db, { vecLoaded: false });
      expect(getCachedContent(`${base}/api`)).toBeNull();
      expect(getCachedContent(`${base}/api`, { allowMangled: true })).not.toBeNull();
    });

    it('do not include HTML, PDF, plugin or new rows', () => {
      addRow('page', '<!doctype html><html><body>Page</body></html>', 'defuddle');
      addRow('doc.pdf', '', 'turndown');
      addRow('thread', 'thread text', 'site-specific');
      addRow('new', '{"a":1}', 'raw');
      for (const path of ['page', 'doc.pdf', 'thread', 'new']) expect(getCachedContent(`${base}/${path}`)).not.toBeNull();
    });
  });
});
