import { beforeEach, afterEach, describe, expect, it, vi } from 'vitest';
import type { EngineEntry } from '../../src/search/core/engine-base.js';
import type { RawSearchResult, SearchEngine, SearchInput } from '../../src/types.js';

const verticalState: { general: EngineEntry[] } = { general: [] };
vi.mock('../../src/search/core/verticals/general.js', () => ({
  getGeneralEngines: () => verticalState.general,
  _resetGeneralEnginesForTest: () => { verticalState.general = []; },
}));
vi.mock('../../src/search/validator.js', () => ({ validateLinks: async <T>(pages: T[]) => pages }));

const { CoreSearchProvider } = await import('../../src/search/core/core-provider.js');
const { HybridSearchProvider } = await import('../../src/search/hybrid/router.js');
const { LegacySearxngProvider } = await import('../../src/search/legacy/searxng-provider.js');
const { _resetBreakersForTest } = await import('../../src/search/core/engine-base.js');
const { initDatabase, closeDatabase } = await import('../../src/cache/db.js');

const query = 'heat pump efficiency in winter';
const rows = (engine: string, host: string, n: number): RawSearchResult[] =>
  Array.from({ length: n }, (_, i) => ({
    title: `Heat pump efficiency ${engine} ${i}`,
    url: `https://${host}/wiki/${engine}_${i}`,
    snippet: `Heat pump efficiency falls in winter, part ${i}`,
    relevance_score: 1 - i / 10,
    engine,
  }));
const answering = (name: string, results: RawSearchResult[]): SearchEngine => ({ name, search: async () => results });
const failing = (name: string): SearchEngine => ({ name, search: async () => { throw new Error('challenge page'); } });

const wiki = rows('wikipedia', 'en.wikipedia.org', 5);
const wikiEntry = (results = wiki): EngineEntry => ({ engine: answering('wikipedia', results), partialIndex: true, quality: 'high' });
const web = rows('searxng', 'web.example', 5).map((r, i) => ({ ...r, url: `https://site${i}.example/page` }));

let sidecar: ReturnType<typeof vi.fn>;
const search = async (input: Partial<SearchInput> = {}) => {
  const hybrid = new HybridSearchProvider(new CoreSearchProvider(), new LegacySearxngProvider());
  const out = await hybrid.search({ query, max_results: 5, category: 'general', ...input }, {
    engines: [{ name: 'searxng', search: sidecar as unknown as SearchEngine['search'] }],
    router: undefined as never,
  });
  if (!out.ok) throw new Error(out.error_reason);
  return out.data;
};
const hosts = (data: { results: { url: string }[] }) => data.results.map((r) => new URL(r.url).hostname);

beforeEach(() => {
  _resetBreakersForTest();
  initDatabase(':memory:');
  sidecar = vi.fn(async () => web);
  verticalState.general = [{ engine: failing('duckduckgo') }, wikiEntry()];
});
afterEach(() => closeDatabase());

// fork: an encyclopedia finds an article for nearly any query, so its answer
// must not pass for the web's.
describe('results only from an engine that covers part of the web', () => {
  it.each([
    ['refused', failing('duckduckgo')],
    ['found nothing', answering('duckduckgo', [])],
  ])('still ask the sidecar when the web engine %s, and rank below its pages', async (_label, engine) => {
    verticalState.general = [{ engine }, wikiEntry()];
    sidecar.mockResolvedValue(web.slice(0, 3));
    const data = await search();
    expect(sidecar).toHaveBeenCalledTimes(1);
    expect(data.fallback_signal).toContain('partial_index_only');
    expect(hosts(data)).toEqual(['site0.example', 'site1.example', 'site2.example', 'en.wikipedia.org', 'en.wikipedia.org']);
  });

  it('take no slot from five sidecar pages', async () => {
    expect(hosts(await search()).every((h) => h.startsWith('site'))).toBe(true);
  });

  it('keep the place of an article the sidecar found too', async () => {
    sidecar.mockResolvedValue([{ ...wiki[0], engine: 'searxng', relevance_score: 1 }, ...web]);
    expect((await search()).results[0].url).toBe(wiki[0].url);
  });

  it('are returned when the sidecar fails', async () => {
    sidecar.mockRejectedValue(new Error('SearXNG returned 500'));
    const data = await search();
    expect(sidecar).toHaveBeenCalled();
    expect(hosts(data)).toEqual(Array(5).fill('en.wikipedia.org'));
    expect(data.status).toBe('partial');
  });

  it('are not cached as the answer: the next search asks again', async () => {
    sidecar.mockRejectedValue(new Error('SearXNG returned 500'));
    await search();
    sidecar.mockResolvedValue(web);
    expect(hosts(await search())[0]).toBe('site0.example');
  });

  it.each<[string, Partial<SearchInput>]>([
    ['names the engine', { search_engines: ['wikipedia'] }],
    ['limits the search to the site', { include_domains: ['wikipedia.org'] }],
    ['names the site in the query', { query: `${query} wikipedia` }],
  ])('are the answer when the caller %s', async (_label, input) => {
    const data = await search(input);
    expect(sidecar).not.toHaveBeenCalled();
    expect(data.results.length).toBeGreaterThan(1);
    expect(hosts(data).every((h) => h === 'en.wikipedia.org')).toBe(true);
  });

  it('do not hide a collapsed pool with one weak web page', async () => {
    const weak = { title: 'Pump shoes', url: 'https://shoes.example/', snippet: 'Heat sale', relevance_score: 1, engine: 'duckduckgo' };
    verticalState.general = [{ engine: failing('bing') }, { engine: answering('duckduckgo', [weak]) }, wikiEntry()];
    await search();
    expect(sidecar).toHaveBeenCalled();
  });

  it('an empty answer from it does not count as an answer either', async () => {
    verticalState.general = [{ engine: failing('duckduckgo') }, wikiEntry([])];
    await search({ include_engine_outcomes: true });
    expect(sidecar).toHaveBeenCalled();
  });

  it('beside a good web set, change nothing: the sidecar is not asked', async () => {
    const ddg = web.map((r) => ({ ...r, engine: 'duckduckgo' }));
    verticalState.general = [{ engine: answering('duckduckgo', ddg), quality: 'medium' }, wikiEntry()];
    const data = await search();
    expect(sidecar).not.toHaveBeenCalled();
    expect(data.fallback_signal).toBeNull();
    expect(hosts(data).every((h) => h.startsWith('site'))).toBe(true);
  });
});
