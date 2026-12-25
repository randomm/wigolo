import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { resetConfig } from '../../../src/config.js';
import { initDatabase, closeDatabase } from '../../../src/cache/db.js';
import { _resetMigrationGuard } from '../../../src/cache/migrations/runner.js';
import { handleDiff } from '../../../src/tools/diff.js';
import { handleFetch } from '../../../src/tools/fetch.js';
import type { SmartRouter } from '../../../src/fetch/router.js';

const URL_UNDER_TEST = 'https://docs.example.com/long';
// Well past the default fetch output budget, so a capped live body would show up
// as a page whose whole tail was deleted.
const paragraphs = Array.from(
  { length: 2500 },
  (_, i) => `<p>Paragraph number ${i} explains one more setting of the example service in plain words.</p>`,
).join('');
const html = `<html><head><title>Long</title></head><body><article><h1>Long</h1>${paragraphs}</article></body></html>`;

const router = {
  fetch: async () => ({
    url: URL_UNDER_TEST, finalUrl: URL_UNDER_TEST, html, contentType: 'text/html',
    statusCode: 200, method: 'http', headers: {},
  }),
} as unknown as SmartRouter;

describe('diff of a long page against its live copy', () => {
  let dir: string;
  const saved = process.env.WIGOLO_DATA_DIR;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'wigolo-diff-long-'));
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

  it('reports no change when the page did not change', async () => {
    const first = await handleFetch({ url: URL_UNDER_TEST }, router);
    expect(first.ok && first.data.markdown).toContain('content truncated');

    const r = await handleDiff({ old: { url: URL_UNDER_TEST } }, router);

    expect(r).toMatchObject({ ok: true, data: { changed: false } });
  }, 60_000);
});
