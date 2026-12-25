// Research with 3+ sub-queries keeps only two engines. The two must be the ones
// not resting, so a resting engine never takes one of the two slots.
// WHY: `engines.slice(0, 2)` kept roster order and could leave the fan-out with
// only resting engines.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { resetConfig } from '../../../src/config.js';
import { recordEngineFailure } from '../../../src/search/core/engine-ledger.js';
import type { RawSearchResult, SearchEngine } from '../../../src/types.js';
import type { SmartRouter } from '../../../src/fetch/router.js';

const ON_TOPIC = Array.from(
  { length: 30 },
  () => 'SQLite FTS5 full text search versus a dedicated vector database tradeoffs for local semantic ranking',
).join('. ');

vi.mock('../../../src/providers/extract-provider.js', () => ({
  getExtractProvider: vi.fn(async () => ({
    name: 'v1' as const,
    extract: vi.fn(async (_html: string, url: string) => ({
      title: `Title for ${url}`,
      markdown: ON_TOPIC,
      metadata: {},
      links: [],
      images: [],
      extractor: 'defuddle' as const,
    })),
  })),
  _resetExtractProviderForTest: vi.fn(),
}));
vi.mock('../../../src/cache/store.js', () => ({
  cacheContent: vi.fn(),
  normalizeUrl: vi.fn((url: string) => url),
}));
vi.mock('../../../src/search/enrich-cache.js', () => ({
  lookupEnrichmentCache: vi.fn(() => null),
}));

const { runResearchPipeline } = await import('../../../src/research/pipeline.js');

let dataDir: string;
let savedDataDir: string | undefined;

beforeEach(() => {
  savedDataDir = process.env.WIGOLO_DATA_DIR;
  dataDir = mkdtempSync(join(tmpdir(), 'wigolo-research-engines-'));
  process.env.WIGOLO_DATA_DIR = dataDir;
  resetConfig();
});

afterEach(() => {
  if (savedDataDir === undefined) delete process.env.WIGOLO_DATA_DIR;
  else process.env.WIGOLO_DATA_DIR = savedDataDir;
  resetConfig();
  rmSync(dataDir, { recursive: true, force: true });
});

function stubEngine(name: string): SearchEngine {
  const results: RawSearchResult[] = [
    { title: `${name} hit`, url: `https://${name}.example.org/a`, snippet: 'SQLite FTS5', relevance_score: 0.9, engine: name },
  ];
  return { name, search: vi.fn().mockResolvedValue(results) } as unknown as SearchEngine;
}

const router = {
  fetch: vi.fn(async (url: string) => ({
    url, finalUrl: url, html: '<p>x</p>', contentType: 'text/html', statusCode: 200, method: 'http', headers: {},
  })),
} as unknown as SmartRouter;

describe('research engine selection with 3+ sub-queries', () => {
  it('does not send to a resting engine when two live engines are available', async () => {
    // A challenge rests the engine at once; the ledger is the cross-process record.
    recordEngineFailure('alpha', { reason: 'challenge' });
    const alpha = stubEngine('alpha');
    const beta = stubEngine('beta');
    const gamma = stubEngine('gamma');

    await runResearchPipeline(
      {
        question: 'SQLite FTS5 vs dedicated vector database tradeoffs for local semantic ranking',
        depth: 'comprehensive',
      },
      [alpha, beta, gamma],
      router,
    );

    expect(vi.mocked(alpha.search)).not.toHaveBeenCalled();
    expect(vi.mocked(beta.search).mock.calls.length).toBeGreaterThan(0);
    expect(vi.mocked(gamma.search).mock.calls.length).toBeGreaterThan(0);
  });

  it('keeps roster order when no engine is resting', async () => {
    const alpha = stubEngine('alpha');
    const beta = stubEngine('beta');
    const gamma = stubEngine('gamma');

    await runResearchPipeline(
      {
        question: 'SQLite FTS5 vs dedicated vector database tradeoffs for local semantic ranking',
        depth: 'comprehensive',
      },
      [alpha, beta, gamma],
      router,
    );

    expect(vi.mocked(alpha.search).mock.calls.length).toBeGreaterThan(0);
    expect(vi.mocked(beta.search).mock.calls.length).toBeGreaterThan(0);
    expect(vi.mocked(gamma.search)).not.toHaveBeenCalled();
  });
});
