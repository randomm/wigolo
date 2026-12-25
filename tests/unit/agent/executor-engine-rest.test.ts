// The agent executor searches through the health-wrapped pool, so an engine
// resting after a challenge sends no request at all, and the search phase still
// completes with the other engines.
// WHY: the agent used bare engines and kept calling a resting engine.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { resetConfig } from '../../../src/config.js';
import { recordEngineFailure } from '../../../src/search/core/engine-ledger.js';
import { wrapWithRetryAndBreaker, _resetBreakersForTest } from '../../../src/search/core/engine-base.js';
import type { RawSearchResult, SearchEngine } from '../../../src/types.js';
import type { SmartRouter } from '../../../src/fetch/router.js';

vi.mock('../../../src/providers/extract-provider.js', () => ({
  getExtractProvider: vi.fn(async () => ({
    name: 'v1' as const,
    extract: vi.fn(async () => ({ title: 't', markdown: '# t', metadata: {}, links: [], images: [], extractor: 'defuddle' })),
  })),
  _resetExtractProviderForTest: vi.fn(),
}));
vi.mock('../../../src/cache/store.js', () => ({
  cacheContent: vi.fn(),
  normalizeUrl: vi.fn((url: string) => url),
}));

const { executeAgentPlan } = await import('../../../src/agent/executor.js');

let dataDir: string;
let savedDataDir: string | undefined;

beforeEach(() => {
  savedDataDir = process.env.WIGOLO_DATA_DIR;
  dataDir = mkdtempSync(join(tmpdir(), 'wigolo-agent-rest-'));
  process.env.WIGOLO_DATA_DIR = dataDir;
  resetConfig();
  _resetBreakersForTest();
});

afterEach(() => {
  if (savedDataDir === undefined) delete process.env.WIGOLO_DATA_DIR;
  else process.env.WIGOLO_DATA_DIR = savedDataDir;
  resetConfig();
  _resetBreakersForTest();
  rmSync(dataDir, { recursive: true, force: true });
});

describe('agent executor and resting engines', () => {
  it('sends no request to a resting engine and still uses the live one', async () => {
    recordEngineFailure('resting-engine', { reason: 'challenge' });
    const liveHits: RawSearchResult[] = [
      { title: 'Live', url: 'https://live.example.org/a', snippet: 's', relevance_score: 1, engine: 'live-engine' } as RawSearchResult,
    ];
    const restingInner = { name: 'resting-engine', search: vi.fn().mockResolvedValue([]) } as unknown as SearchEngine;
    const liveInner = { name: 'live-engine', search: vi.fn().mockResolvedValue(liveHits) } as unknown as SearchEngine;
    const pool = [wrapWithRetryAndBreaker(restingInner), wrapWithRetryAndBreaker(liveInner)];
    const router = {
      fetch: vi.fn(async (url: string) => ({
        url, finalUrl: url, html: '<p>x</p>', contentType: 'text/html', statusCode: 200, method: 'http', headers: {},
      })),
    } as unknown as SmartRouter;

    const res = await executeAgentPlan(
      { searches: ['sqlite indexes'], urls: [], notes: '', samplingUsed: false },
      pool,
      router,
      { maxPages: 3, deadlineMs: Date.now() + 60_000 },
      'sqlite indexes',
    );

    expect(restingInner.search).not.toHaveBeenCalled();
    expect(liveInner.search).toHaveBeenCalledTimes(1);
    expect(res.sources.map((s) => s.url)).toContain('https://live.example.org/a');
  });
});
