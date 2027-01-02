import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { closeDatabase, getDatabase, initDatabase } from '../../../src/cache/db.js';
import {
  cacheContent,
  countCachedUrls,
  countCachedUrlsForDomain,
  normalizeUrl,
} from '../../../src/cache/store.js';
import { SqliteVecStore } from '../../../src/cache/sqlite-vec-store.js';
import {
  _resetCacheCleanupForTest,
  CACHE_CLEANUP_FIRST_DELAY_MS,
  cleanupCacheByAge,
  startCacheAgeCleanup,
} from '../../../src/cache/age-cleanup.js';
import { getConfig, resetConfig } from '../../../src/config.js';
import type { ExtractionResult, RawFetchResult } from '../../../src/types.js';

function raw(url: string, finalUrl = url): RawFetchResult {
  return {
    url,
    finalUrl,
    html: '<html><body>page</body></html>',
    contentType: 'text/html',
    statusCode: 200,
    method: 'http',
    headers: {},
  };
}

function timestamp(offsetMs: number): string {
  return new Date(Date.now() + offsetMs).toISOString().replace('T', ' ').replace(/\.\d+Z$/, '');
}

function extraction(markdown: string): ExtractionResult {
  return {
    title: 'Page',
    markdown,
    metadata: {},
    links: [],
    images: [],
    extractor: 'defuddle',
  };
}

describe('fork cache regressions', () => {
  const originalMaxAge = process.env.WIGOLO_CACHE_MAX_AGE_DAYS;

  beforeEach(() => {
    resetConfig();
    initDatabase(':memory:');
    _resetCacheCleanupForTest();
  });

  afterEach(() => {
    closeDatabase();
    resetConfig();
    if (originalMaxAge === undefined) delete process.env.WIGOLO_CACHE_MAX_AGE_DAYS;
    else process.env.WIGOLO_CACHE_MAX_AGE_DAYS = originalMaxAge;
    vi.useRealTimers();
  });

  it('counts rows through a covering index', () => {
    cacheContent(raw('https://example.com/a'), extraction('a'));
    cacheContent(raw('https://example.com/b'), extraction('b'));
    expect(countCachedUrls()).toBe(2);

    const db = getDatabase();
    const plan = db.prepare(`
      EXPLAIN QUERY PLAN
      SELECT COUNT(*) AS n FROM url_cache INDEXED BY idx_url_cache_normalized
    `).all() as Array<{ detail: string }>;
    expect(plan.map((row) => row.detail).join('\n')).toContain(
      'USING COVERING INDEX idx_url_cache_normalized',
    );
  });

  it('matches the old exact-host counts with indexed normalized_url ranges', () => {
    const db = getDatabase();
    const urls = [
      'http://example.com',
      'https://example.com',
      'http://example.com/a',
      'https://example.com/a',
      'http://www.example.com/b',
      'https://www.example.com/b',
      'http://www.example.com/c',
      'https://www.example.com/c',
      'http://sub.example.com/a',
      'http://example.com:8080/a',
      'http://example.com.evil/a',
      'ftp://example.com/a',
    ];
    const insert = db.prepare(`
      INSERT INTO url_cache (url, normalized_url, fetched_at) VALUES (?, ?, ?)
    `);
    for (const url of urls) insert.run(url, normalizeUrl(url), '2024-01-01 00:00:00');

    const legacyCount = (domain: string): number => {
      const normalized = domain.toLowerCase().replace(/^www\./, '');
      const row = db.prepare(`
        SELECT COUNT(*) AS n FROM url_cache
        WHERE url LIKE 'http://' || ? || '/%'
           OR url LIKE 'https://' || ? || '/%'
           OR url LIKE 'http://www.' || ? || '/%'
           OR url LIKE 'https://www.' || ? || '/%'
           OR url = 'http://' || ?
           OR url = 'https://' || ?
           OR url = 'http://www.' || ?
           OR url = 'https://www.' || ?
      `).get(normalized, normalized, normalized, normalized, normalized, normalized, normalized, normalized) as { n: number };
      return row.n;
    };

    for (const domain of ['example.com', 'www.example.com', 'EXAMPLE.COM']) {
      expect(countCachedUrlsForDomain(domain)).toBe(legacyCount(domain));
      expect(countCachedUrlsForDomain(domain)).toBe(8);
    }

    const httpOrigin = 'http://example.com';
    const httpsOrigin = 'https://example.com';
    const plan = db.prepare(`
      EXPLAIN QUERY PLAN
      SELECT COUNT(*) AS n FROM url_cache
      WHERE normalized_url = ?
         OR normalized_url = ?
         OR (normalized_url >= ? AND normalized_url < ?)
         OR (normalized_url >= ? AND normalized_url < ?)
    `).all(
      httpOrigin,
      httpsOrigin,
      `${httpOrigin}/`,
      `${httpOrigin}0`,
      `${httpsOrigin}/`,
      `${httpsOrigin}0`,
    ) as Array<{ detail: string }>;
    const details = plan.map((row) => row.detail).join('\n');
    expect(details).toContain('SEARCH url_cache USING COVERING INDEX idx_url_cache_normalized');
    expect(details).not.toContain('SCAN url_cache');
  });

  it('keeps the row id and makes FTS exact after a refresh', () => {
    const url = 'https://example.com/refresh';
    cacheContent(raw(url), extraction('oldtokenunique old words'));
    const db = getDatabase();
    const first = db.prepare('SELECT id, created_at FROM url_cache WHERE url = ?').get(url) as {
      id: number;
      created_at: string;
    };
    db.prepare(`UPDATE url_cache SET created_at = '2000-01-01 00:00:00', updated_at = '2000-01-01 00:00:00' WHERE id = ?`).run(first.id);

    cacheContent(raw(url), extraction('newtokenunique new words'));
    const refreshed = db.prepare('SELECT * FROM url_cache WHERE id = ?').get(first.id) as {
      id: number;
      markdown: string;
      created_at: string;
      updated_at: string;
    };
    expect(refreshed.id).toBe(first.id);
    expect(refreshed.markdown).toContain('newtokenunique');
    expect(refreshed.created_at).toBe('2000-01-01 00:00:00');
    expect(refreshed.updated_at).not.toBe('2000-01-01 00:00:00');
    expect(db.prepare('SELECT rowid FROM url_cache_fts WHERE url_cache_fts MATCH ?').all('oldtokenunique')).toEqual([]);
    expect(db.prepare('SELECT rowid FROM url_cache_fts WHERE url_cache_fts MATCH ?').all('newtokenunique')).toHaveLength(1);
    expect(() => db.prepare(`INSERT INTO url_cache_fts(url_cache_fts) VALUES('integrity-check')`).run()).not.toThrow();
  });

  it('upserts through either UNIQUE constraint without replacing the row', () => {
    const url = 'https://example.com/same-url';
    cacheContent(raw(url), extraction('first'));
    const db = getDatabase();
    const first = db.prepare('SELECT id FROM url_cache WHERE url = ?').get(url) as { id: number };

    cacheContent(raw(url, 'https://example.com/changed-normalized'), extraction('second'));
    let rows = db.prepare('SELECT id, normalized_url FROM url_cache').all() as Array<{ id: number; normalized_url: string }>;
    expect(rows).toHaveLength(1);
    expect(rows[0].id).toBe(first.id);
    expect(rows[0].normalized_url).toBe('https://example.com/changed-normalized');

    cacheContent(raw('https://example.com/different-url', 'https://example.com/changed-normalized'), extraction('third'));
    rows = db.prepare('SELECT id, url FROM url_cache').all() as Array<{ id: number; url: string }>;
    expect(rows).toHaveLength(1);
    expect(rows[0].id).toBe(first.id);
    expect(rows[0].url).toBe('https://example.com/different-url');
  });

  it('deletes only aged pages and long-expired searches, including vectors', async () => {
    const db = getDatabase();
    const oldUrl = 'https://example.com/old';
    const freshUrl = 'https://example.com/fresh';
    cacheContent(raw(oldUrl), extraction('old'));
    cacheContent(raw(freshUrl), extraction('fresh'));
    db.prepare(`UPDATE url_cache SET fetched_at = datetime('now', '-10 days') WHERE url = ?`).run(oldUrl);

    const vectors = new SqliteVecStore(db);
    const vector = new Float32Array(384).fill(0.1);
    await vectors.upsert([
      { id: normalizeUrl(oldUrl), vector, metadata: { url: normalizeUrl(oldUrl), contentHash: 'old', modelId: 'test' } },
      { id: normalizeUrl(freshUrl), vector, metadata: { url: normalizeUrl(freshUrl), contentHash: 'fresh', modelId: 'test' } },
    ]);

    const searchInsert = db.prepare(`
      INSERT INTO search_cache (query, query_hash, results, engines_used, searched_at, expires_at)
      VALUES (?, ?, '[]', '[]', ?, ?)
    `);
    searchInsert.run('old expired', 'old-expired', '2024-01-01 00:00:00', '2024-01-02 00:00:00');
    searchInsert.run('recently expired', 'recent-expired', '2024-01-01 00:00:00', timestamp(-60 * 60 * 1000));
    searchInsert.run('old but valid', 'old-valid', '2024-01-01 00:00:00', timestamp(24 * 60 * 60 * 1000));
    searchInsert.run('no expiry', 'no-expiry', '2024-01-01 00:00:00', null);

    expect(await cleanupCacheByAge(0)).toBe(0);
    expect(await cleanupCacheByAge(1)).toBe(2);
    expect(db.prepare('SELECT COUNT(*) AS n FROM url_cache WHERE url = ?').get(oldUrl)).toEqual({ n: 0 });
    expect(db.prepare('SELECT COUNT(*) AS n FROM url_cache WHERE url = ?').get(freshUrl)).toEqual({ n: 1 });
    expect(db.prepare('SELECT COUNT(*) AS n FROM vec_id_map WHERE external_id = ?').get(normalizeUrl(oldUrl))).toEqual({ n: 0 });
    expect(db.prepare('SELECT COUNT(*) AS n FROM vec_id_map WHERE external_id = ?').get(normalizeUrl(freshUrl))).toEqual({ n: 1 });
    expect(db.prepare('SELECT query_hash FROM search_cache ORDER BY query_hash').all().map((row) => (row as { query_hash: string }).query_hash)).toEqual([
      'no-expiry', 'old-valid', 'recent-expired',
    ]);
  });

  it('stores a page that clashes with one row by url and another by normalized url', () => {
    cacheContent(raw('https://a.example/x', 'https://a.example/old'), extraction('first'));
    cacheContent(raw('https://a.example/y', 'https://a.example/new'), extraction('second'));
    cacheContent(raw('https://a.example/x', 'https://a.example/new'), extraction('third'));
    const rows = getDatabase().prepare('SELECT url, markdown FROM url_cache').all();
    expect(rows).toEqual([{ url: 'https://a.example/x', markdown: 'third' }]);
    getDatabase().prepare("INSERT INTO url_cache_fts(url_cache_fts) VALUES ('integrity-check')").run();
  });

  it('walks past fresh rows to old ones in later windows, and goes on in the next run', async () => {
    const db = getDatabase();
    for (let i = 0; i < 250; i++) cacheContent(raw(`https://a.example/${i}`), extraction(`page ${i}`));
    const age = db.prepare('UPDATE url_cache SET fetched_at = ? WHERE url = ?');
    age.run(timestamp(-9 * 86_400_000), 'https://a.example/240');
    expect(await cleanupCacheByAge(7)).toBe(1);
    age.run(timestamp(-9 * 86_400_000), 'https://a.example/3');
    expect(await cleanupCacheByAge(7)).toBe(1);
    expect(countCachedUrls()).toBe(248);
  });

  it('reads the opt-in setting and stops the daemon timer', () => {
    delete process.env.WIGOLO_CACHE_MAX_AGE_DAYS;
    resetConfig();
    expect(getConfig().cacheMaxAgeDays).toBe(0);
    process.env.WIGOLO_CACHE_MAX_AGE_DAYS = '2';
    resetConfig();
    expect(getConfig().cacheMaxAgeDays).toBe(2);

    vi.useFakeTimers();
    const stop = startCacheAgeCleanup();
    expect(vi.getTimerCount()).toBe(1);
    expect(CACHE_CLEANUP_FIRST_DELAY_MS).toBe(5 * 60 * 1000);
    stop();
    expect(vi.getTimerCount()).toBe(0);
  });
});
