import { beforeEach, afterEach, describe, expect, it, vi } from 'vitest';
import type { EngineEntry } from '../../src/search/core/engine-base.js';
import type { RawSearchResult, SearchEngine, SearchInput } from '../../src/types.js';

const verticalState: { general: EngineEntry[] } = { general: [] };
vi.mock('../../src/search/core/verticals/general.js', () => ({
  getGeneralEngines: () => verticalState.general,
  _resetGeneralEnginesForTest: () => { verticalState.general = []; },
}));
vi.mock('../../src/search/validator.js', () => ({ validateLinks: async <T>(pages: T[]) => pages }));
vi.mock('../../src/integrations/cloud/llm/run.js', () => ({ isLlmConfiguredWithKeyStore: async () => false }));
const provider = vi.hoisted(() => ({ current: undefined as unknown }));
vi.mock('../../src/providers/search-provider.js', () => ({ getSearchProvider: async () => provider.current }));

const { CoreSearchProvider } = await import('../../src/search/core/core-provider.js');
const { HybridSearchProvider } = await import('../../src/search/hybrid/router.js');
const { LegacySearxngProvider } = await import('../../src/search/legacy/searxng-provider.js');
const { handleSearch } = await import('../../src/tools/search.js');
const { _resetBreakersForTest } = await import('../../src/search/core/engine-base.js');
const { initDatabase, closeDatabase } = await import('../../src/cache/db.js');

const page = (i: number): RawSearchResult => ({
  title: `Heat pump winter ${i}`, url: `https://docs.example.com/other/${i}`,
  snippet: `How a heat pump works, part ${i}`, relevance_score: 1 - i / 10, engine: 'searxng',
});
let sidecar: ReturnType<typeof vi.fn>;
const search = async (input: SearchInput) => {
  const out = await handleSearch({ category: 'general', ...input }, [{ name: 'searxng', search: sidecar as unknown as SearchEngine['search'] }], undefined as never);
  if (!out.ok) throw new Error(out.error_reason);
  return out.data;
};

// The mocked rosters make no request; anything else must not reach a live service.
const noNetwork = vi.fn(async () => { throw new Error('no network in this test'); });

beforeEach(() => {
  noNetwork.mockClear();
  vi.stubGlobal('fetch', noNetwork);
  _resetBreakersForTest();
  initDatabase(':memory:');
  provider.current = new HybridSearchProvider(new CoreSearchProvider(), new LegacySearxngProvider());
  sidecar = vi.fn(async () => [page(0), page(1)]);
  verticalState.general = [{ engine: { name: 'duckduckgo', search: async () => { throw new Error('challenge page'); } } }];
});
afterEach(() => {
  closeDatabase();
  vi.unstubAllGlobals();
  expect(noNetwork).not.toHaveBeenCalled();
});

// Why: clients pass `warning` and `notice` on to agents, which drop good
// results when the text beside them says that the search failed.
describe('a fallback that answered', () => {
  it('leaves no text that says the search failed', async () => {
    const data = await search({ query: 'heat pump winter' });
    expect(data.results).toHaveLength(2);
    expect(data).toMatchObject({ status: 'partial', reason: 'some_engines_failed' });
    for (const field of ['warning', 'notice', 'error', 'next_step', 'retry_after_seconds', 'hint']) {
      expect(data).not.toHaveProperty(field);
    }
    // The engine that failed is still named where engines are listed.
    expect(data.engine_warnings?.map((w) => w.engine)).toEqual(['duckduckgo']);
  });

  it('drops the cache-miss advice and keeps the deprecation note', async () => {
    const plain = await search({ query: 'heat pump winter', search_depth: 'ultra-fast' });
    expect(plain.results).toHaveLength(2);
    expect(plain).not.toHaveProperty('notice');
    const old = await search({ query: 'heat pump winter', search_depth: 'ultra-fast', include_content: false });
    expect(old.notice).toMatch(/include_content/);
    expect(old.notice).not.toMatch(/cache miss/);
  });

  it('keeps what is still true: no page under the path that was asked for', async () => {
    const data = await search({ query: 'heat pump winter site:docs.example.com/manual' });
    expect(data.results.length).toBeGreaterThan(0);
    expect(data.notice).toMatch(/No result is under docs\.example\.com\/manual/);
    expect(data).not.toHaveProperty('warning');
  });

  it('keeps a warning of its own', async () => {
    const foreign = { ...page(3), title: 'Тепловой насос для дома', snippet: 'Как работает тепловой насос зимой и летом', url: 'https://a.example/ru' };
    sidecar.mockResolvedValue([foreign]);
    expect((await search({ query: 'heat pump winter' })).warning).toMatch(/^engine_language_mismatch/);
  });

  it('gives its answer instead of the complaint that core had no sources', async () => {
    const data = await search({ query: 'heat pump winter', format: 'answer' });
    expect(data.answer).toBeTruthy();
    expect(data.citations?.length).toBeGreaterThan(0);
    expect(data.warning ?? '').not.toMatch(/failed|No sources/i);
  });
});

it('keeps the failure text when the fallback found nothing either', async () => {
  sidecar.mockRejectedValue(new Error('SearXNG returned 500'));
  const data = await search({ query: 'heat pump winter' });
  expect(data.results).toEqual([]);
  expect(data.status).toBe('failed');
  expect(data.warning).toMatch(/all engines failed/);
  expect(data.next_step).toBeTruthy();
});
