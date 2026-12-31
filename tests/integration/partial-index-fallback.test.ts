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
const { _resetBreakersForTest, wrapWithRetryAndBreaker } = await import('../../src/search/core/engine-base.js');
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
const search = async (input: Partial<SearchInput> = {}, provider?: InstanceType<typeof CoreSearchProvider>) => {
  const hybrid = new HybridSearchProvider(new CoreSearchProvider(), new LegacySearxngProvider());
  const out = await (provider ?? hybrid).search({ query, max_results: 5, category: 'general', ...input }, {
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

  it('beside a good web set, change nothing: the sidecar is not asked', async () => {
    const ddg = web.map((r) => ({ ...r, engine: 'duckduckgo' }));
    verticalState.general = [{ engine: answering('duckduckgo', ddg), quality: 'medium' }, wikiEntry()];
    const data = await search();
    expect(sidecar).not.toHaveBeenCalled();
    expect(data.fallback_signal).toBeNull();
    expect(hosts(data).every((h) => h.startsWith('site'))).toBe(true);
  });
});

// Why: unless the default ranking runs, the scores stay raw until they are
// stretched to 1.0, and rows below the score floor are dropped.
describe.each(['fast', 'deep'] as const)('the lower rank of its articles drops no row at search_depth %s', (search_depth) => {
  const bing = web.map((r) => ({ ...r, engine: 'bing' }));
  const loose = wiki.map((r, i) => ({ ...r, title: `Heat pump ${i}`, snippet: 'moves warmth between two places' }));

  it.each<[string, EngineEntry[], Partial<SearchInput>]>([
    ['the only answer', [{ engine: failing('duckduckgo') }, wikiEntry()], {}],
    ['the only answer of a larger pool', [...['a', 'b', 'c', 'd'].map((n) => ({ engine: failing(n) })), wikiEntry()], {}],
    ['named by the caller', [{ engine: failing('duckduckgo') }, wikiEntry()], { search_engines: ['wikipedia'] }],
    ['named, with few query words', [{ engine: failing('duckduckgo') }, wikiEntry(loose)], { search_engines: ['wikipedia'] }],
    ['beside five web pages', [{ engine: answering('bing', bing) }, { engine: failing('duckduckgo') }, wikiEntry()], {}],
  ])('%s', async (_label, engines, input) => {
    verticalState.general = engines;
    expect((await search({ search_depth, ...input }, new CoreSearchProvider())).results).toHaveLength(5);
    sidecar.mockRejectedValue(new Error('SearXNG returned 500'));
    expect((await search({ search_depth, force_refresh: true, ...input })).results).toHaveLength(5);
  });
});

it.each<[string, Partial<SearchInput>]>([
  ['the query', { query: 'heat pump efficiency according to wikipedia' }],
  ['the domain filter', { include_domains: ['wikipedia.org', 'b.example'] }],
])('its articles keep their full rank when %s names the site', async (_label, input) => {
  const page = { title: 'Heat pump efficiency', url: 'https://b.example/notes', snippet: 'in winter, according to wikipedia', relevance_score: 1, engine: 'duckduckgo' };
  verticalState.general = [{ engine: answering('duckduckgo', [page]) }, wikiEntry()];
  expect(hosts(await search(input))[0]).toBe('en.wikipedia.org');
  // The merge with the sidecar's pages moves them down no more than the ranking does.
  verticalState.general = [{ engine: failing('duckduckgo') }, wikiEntry()];
  sidecar.mockResolvedValue([page]);
  expect(hosts(await search({ ...input, force_refresh: true })).indexOf('en.wikipedia.org')).toBe(0);
});

it('naming the engine leaves no pool-collapse flag on a good answer', async () => {
  const data = await search({ search_engines: ['wikipedia'] });
  expect(data.engine_pool).toMatchObject({ healthy: 1, total: 1, degraded: false });
});

describe('the answer and its sources', () => {
  const cited = (data: { citations?: { url: string }[] }) => data.citations?.map((c) => new URL(c.url).hostname);

  it('come from the sidecar when its pages are the results', async () => {
    const data = await search({ format: 'answer', citation_format: 'anthropic_tags' });
    expect(cited(data)).toEqual(hosts(data));
    expect(data.answer).toContain('searxng 0');
    expect(data.citations_xml).toContain('https://site0.example/page');
    expect(JSON.stringify([data.answer, data.citations_xml])).not.toContain('wikipedia');
  });

  it('come with citations_xml when core found nothing', async () => {
    verticalState.general = [{ engine: failing('duckduckgo') }];
    const data = await search({ format: 'answer', citation_format: 'anthropic_tags' });
    expect(data.citations_xml?.match(/<source /g)).toHaveLength(data.citations!.length);
  });

  // Why: the merge cuts the list, and an answer that cites a page the caller
  // never sees cannot be checked.
  it('name no page that the merge cut: both sites asked for', async () => {
    sidecar.mockResolvedValue(web.map((r, i) => ({ ...r, url: `https://b.example/p${i}` })));
    const include_domains = ['wikipedia.org', 'b.example'];
    const data = await search({ format: 'answer', citation_format: 'anthropic_tags', include_domains });
    expect(new Set(hosts(data)).size).toBe(2);
    expect(data.citations?.map((c) => c.url)).toEqual(data.results.map((r) => r.url));
    for (const { url } of data.results) {
      expect(data.answer).toContain(url);
      expect(data.citations_xml).toContain(url);
    }
    const plain = await search({ citation_format: 'json', include_domains, force_refresh: true });
    expect(plain.citations?.map((c) => c.url)).toEqual(plain.results.map((r) => r.url));
  });

  it('name no page that the merge cut: one in another language', async () => {
    const cs = { title: 'Tepelné čerpadlo v zimě', url: 'https://cs.example/', engine: 'searxng', relevance_score: 1,
      snippet: 'Účinnost čerpadla při nízkých teplotách, přehled měření a zkušeností uživatelů' };
    sidecar.mockResolvedValue([cs, ...web.slice(0, 4)]);
    const data = await search({ query: 'how does heat pump efficiency change in winter', format: 'answer' });
    const shown = new Set(data.results.map((r) => r.url));
    expect(data.citations?.length).toBeGreaterThan(0);
    expect(data.citations?.filter((c) => !shown.has(c.url))).toEqual([]);
  });

  it('stay with the articles when the sidecar fails', async () => {
    sidecar.mockRejectedValue(new Error('SearXNG returned 500'));
    expect(new Set(cited(await search({ format: 'answer' })))).toEqual(new Set(['en.wikipedia.org']));
  });

  it('match the results without an answer too', async () => {
    const data = await search({ citation_format: 'anthropic_tags' });
    expect(cited(data)).toEqual(hosts(data));
    expect(data.citations_xml?.match(/<source /g)).toHaveLength(5);
  });
});

// Why: articles are an extra. Their six-second spacing must not slow down or
// mark as failed a search that the web engines answered.
describe('spacing of an engine that covers part of the web', () => {
  const paced = (results = wiki, asksNothing = false) => {
    const send = vi.fn(async () => results);
    const engine = wrapWithRetryAndBreaker(
      { name: 'wikipedia', search: send, asksNothing: () => asksNothing }, { minIntervalMs: 2_000 });
    return { send, entry: { engine, partialIndex: true } satisfies EngineEntry };
  };
  const slow = { name: 'bing', search: async () => {
    await new Promise((resolve) => setTimeout(resolve, 50));
    return web.slice(0, 2).map((r) => ({ ...r, engine: 'bing' }));
  } };

  it('never holds up a search that also asks web engines', async () => {
    const { send, entry } = paced();
    verticalState.general = [{ engine: slow }, entry];
    await search();
    const start = Date.now();
    const data = await search({ query: 'heat pump efficiency in summer' });
    expect(Date.now() - start).toBeLessThan(1_000);
    expect(send).toHaveBeenCalledTimes(1);
    expect(data.status).toBe('ok');
    expect(data.engine_pool).toMatchObject({ healthy: 1, total: 1 });
    expect(data.engine_telemetry?.find((t) => t.name === 'wikipedia')).toMatchObject({ outcome: 'skipped', reason: 'not_needed' });
  });

  it('still says that every engine failed when only the skipped one did not', async () => {
    const { entry } = paced();
    verticalState.general = [{ engine: failing('duckduckgo') }, entry];
    await search();
    sidecar.mockRejectedValue(new Error('SearXNG returned 500'));
    expect(await search({ query: 'heat pump efficiency in summer' })).toMatchObject({ status: 'failed', reason: 'all_engines_failed' });
  });

  it('is waited for when no other engine is asked', async () => {
    const { send, entry } = paced();
    verticalState.general = [entry];
    await search();
    expect((await search({ query: 'heat pump efficiency in summer' })).results.length).toBeGreaterThan(0);
    expect(send).toHaveBeenCalledTimes(2);
  });

  it.each<[string, Partial<SearchInput>]>([
    ['the domain filter', { include_domains: ['en.wikipedia.org'] }],
    ['the query', { query: 'heat pump according to wikipedia' }],
    ['the engine list', { search_engines: ['wikipedia', 'duckduckgo'] }],
  ])('is waited for, and reported as pacing, when %s names it', async (_label, input) => {
    const { send, entry } = paced();
    verticalState.general = [{ engine: failing('duckduckgo') }, entry];
    const core = new CoreSearchProvider();
    await search({ ...input, force_refresh: true }, core);
    expect((await search({ ...input, force_refresh: true }, core)).results.length).toBeGreaterThan(0);
    expect(send).toHaveBeenCalledTimes(2);
    // The third slot is too far off for a pool that waits 3.5 s.
    const far = wrapWithRetryAndBreaker({ name: 'wikipedia', search: async () => wiki }, { minIntervalMs: 20_000 });
    verticalState.general = [{ engine: failing('duckduckgo') }, { engine: far, partialIndex: true }];
    _resetBreakersForTest();
    await search({ ...input, force_refresh: true }, core);
    const data = await search({ ...input, force_refresh: true }, core);
    expect(data.engine_telemetry?.find((t) => t.name === 'wikipedia')).toMatchObject({ outcome: 'skipped', reason: 'paced' });
  });

  it('is not used up by a search that sends it no request', async () => {
    const idle = paced(wiki, true);
    verticalState.general = [{ engine: slow }, idle.entry];
    await search();
    expect(idle.send).not.toHaveBeenCalled();
    const { send, entry } = paced();
    verticalState.general = [{ engine: slow }, entry];
    await search({ query: 'heat pump efficiency in summer' });
    expect(send).toHaveBeenCalledTimes(1);
  });
});
