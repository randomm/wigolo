import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { resetConfig } from '../../../../src/config.js';
import { initDatabase, closeDatabase } from '../../../../src/cache/db.js';
import { runSearxngSearch } from '../../../../src/search/legacy/searxng-orchestrator.js';
import { SearxngClient } from '../../../../src/search/searxng.js';
import type { SmartRouter } from '../../../../src/fetch/router.js';
import type { SearchInput } from '../../../../src/types.js';

vi.mock('../../../../src/search/validator.js', () => ({
  validateLinks: async <T>(results: T[]) => results,
}));

const router = {} as SmartRouter;

// fork: SearXNG leaves out every engine that has no time filter as soon as a
// request carries time_range, and says nothing about it.
describe('time_range sent to the aggregator', () => {
  let dir: string;
  let asked: URL[];
  const savedDataDir = process.env.WIGOLO_DATA_DIR;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'wigolo-time-range-'));
    process.env.WIGOLO_DATA_DIR = dir;
    resetConfig();
    initDatabase(join(dir, 'wigolo.db'));
    // The year rule compares with the clock, so the clock is fixed.
    vi.useFakeTimers({ now: new Date('2026-06-15T12:00:00Z'), toFake: ['Date'] });
    asked = [];
    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
      asked.push(new URL(url));
      return new Response(JSON.stringify({
        results: [{ title: 'Laptop guide', url: 'https://a.example/laptops', content: 'Laptops compared', engine: 'x', engines: ['x'] }],
      }));
    }));
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.useRealTimers();
    closeDatabase();
    rmSync(dir, { recursive: true, force: true });
    if (savedDataDir === undefined) delete process.env.WIGOLO_DATA_DIR;
    else process.env.WIGOLO_DATA_DIR = savedDataDir;
    resetConfig();
  });

  const run = async (input: SearchInput): Promise<(string | null)[]> => {
    asked = [];
    const out = await runSearxngSearch(input, { engines: [new SearxngClient('http://aggregator.test')], router });
    expect(out.ok).toBe(true);
    return asked.map((u) => u.searchParams.get('time_range'));
  };

  it.each<[string, SearchInput]>([
    ['the current year', { query: 'laptop guide 2026' }],
    ['a recency word', { query: 'latest laptop guide' }],
    ['several queries', { query: ['laptop guide 2026', 'new laptops'] }],
    ['the single-query path', { query: 'latest laptop guide', mode: 'cache' }],
  ])('is absent when only the query hints at recency: %s', async (_label, input) => {
    const sent = await run(input);
    expect(sent.length).toBeGreaterThan(0);
    expect(sent.every((t) => t === null)).toBe(true);
    // The hybrid provider and the no-results advice read the same object.
    expect(input.time_range).toBeUndefined();
  });

  it('is passed on when the caller set it', async () => {
    expect(await run({ query: 'laptop guide 2026', time_range: 'month' })).toEqual(['month']);
  });

  it('a recency query still bypasses the search cache', async () => {
    expect(await run({ query: 'laptop guide 2026' })).toHaveLength(1);
    expect(await run({ query: 'laptop guide 2026' })).toHaveLength(1);
    expect(await run({ query: 'laptop guide' })).toHaveLength(1);
    expect(await run({ query: 'laptop guide' })).toHaveLength(0);
  });
});
