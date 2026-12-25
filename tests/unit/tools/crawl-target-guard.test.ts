import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { resetConfig } from '../../../src/config.js';
import { initDatabase, closeDatabase } from '../../../src/cache/db.js';
import { _resetMigrationGuard } from '../../../src/cache/migrations/runner.js';
import { handleCrawl } from '../../../src/tools/crawl.js';
import type { SmartRouter } from '../../../src/fetch/router.js';

// A site's sitemap is that site's own text. It must not be able to send the
// crawler to an address the caller could not have crawled directly.
const SEED = 'https://docs.example.com/';
const FORBIDDEN = ['http://10.0.0.5/s.xml', 'http://169.254.169.254/s.xml', 'http://127.0.0.1:9000/s.xml'];
const PAGES = [
  'http://10.0.0.5/admin', 'http://127.0.0.1:9000/admin',
  ...Array.from({ length: 5 }, (_, i) => `https://docs.example.com/p${i}`),
];

describe('crawl refuses private addresses named by a sitemap', () => {
  let dir: string;
  const saved = process.env.WIGOLO_DATA_DIR;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'wigolo-crawl-guard-'));
    process.env.WIGOLO_DATA_DIR = dir;
    resetConfig();
    _resetMigrationGuard();
    initDatabase(join(dir, 'cache.db'));
  });
  afterEach(() => {
    closeDatabase();
    if (saved === undefined) delete process.env.WIGOLO_DATA_DIR;
    else process.env.WIGOLO_DATA_DIR = saved;
    resetConfig();
    rmSync(dir, { recursive: true, force: true });
  });

  it.each(['auto', 'sitemap', 'map'] as const)('strategy %s', async (strategy) => {
    const requested: string[] = [];
    const router = {
      getDomainStats: vi.fn(),
      fetch: async (url: string) => {
        requested.push(url);
        const html = url.endsWith('/robots.txt')
          ? ['User-agent: *', 'Allow: /', ...FORBIDDEN.map((u) => `Sitemap: ${u}`), `Sitemap: ${SEED}sitemap.xml`].join('\n')
          : url.endsWith('sitemap.xml')
            ? `<urlset>${PAGES.map((u) => `<url><loc>${u}</loc></url>`).join('')}</urlset>`
            : '<html><body><article><h1>Page</h1><p>Some ordinary page text for the test.</p></article></body></html>';
        return { url, finalUrl: url, html, contentType: 'text/html', statusCode: 200, method: 'http', headers: {} };
      },
    } as unknown as SmartRouter;

    await handleCrawl({ url: SEED, strategy, max_pages: 10, max_depth: 1 }, router);

    expect(requested.filter((u) => /10\.0\.0\.5|169\.254|127\.0\.0\.1/.test(u))).toEqual([]);
    expect(requested).toContain(`${SEED}sitemap.xml`);
  }, 30_000);
});
