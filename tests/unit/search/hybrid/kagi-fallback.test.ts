import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { HybridSearchProvider } from '../../../../src/search/hybrid/router.js';
import { LegacySearxngProvider } from '../../../../src/search/legacy/searxng-provider.js';
import { KagiEngine, _resetKagiForTest } from '../../../../src/search/engines/kagi.js';
import { closeDatabase, getDatabase, initDatabase } from '../../../../src/cache/db.js';
import { markPartialIndexRow } from '../../../../src/search/partial-index.js';
import { resetConfig } from '../../../../src/config.js';
import type {
  SearchContext,
  SearchProvider,
} from '../../../../src/providers/search-provider.js';
import type {
  RawSearchResult,
  SearchEngine,
  SearchInput,
  SearchOutput,
  SearchResultItem,
  StageResult,
} from '../../../../src/types.js';

function result(title: string, url: string, score = 0.5, snippet = ''): SearchResultItem {
  return { title, url, snippet, relevance_score: score };
}

function raw(title: string, url: string, snippet = ''): RawSearchResult {
  return { title, url, snippet, relevance_score: 0.9, engine: 'kagi' };
}

function ok(out: Partial<SearchOutput> = {}): StageResult<SearchOutput> {
  return {
    ok: true,
    data: { results: [], query: 'next', engines_used: [], total_time_ms: 1, ...out },
  };
}

function fail(message: string): StageResult<SearchOutput> {
  return { ok: false, error: 'no_results', error_reason: message, stage: 'search' };
}

function context(): SearchContext {
  return { engines: [], router: {} as SearchContext['router'] };
}

interface MockProvider extends SearchProvider {
  search: ReturnType<typeof vi.fn>;
}

function provider(name: 'core' | 'searxng', impl: (input: SearchInput, ctx: SearchContext) => StageResult<SearchOutput> | Promise<StageResult<SearchOutput>>): MockProvider {
  return { name, search: vi.fn(async (input: SearchInput, ctx: SearchContext) => impl(input, ctx)) } as MockProvider;
}

function weakCore(extra: Partial<SearchOutput> = {}): MockProvider {
  return provider('core', () => ok({
    results: [result('Online Shopping', 'https://next.co.uk/', 1)],
    engines_used: ['bing'],
    ...extra,
  }));
}

function strongCore(): MockProvider {
  return provider('core', () => ok({
    results: [
      result('alpha beta gamma one', 'https://one.example/'),
      result('alpha beta gamma two', 'https://two.example/'),
      result('alpha beta gamma three', 'https://three.example/'),
    ],
    engines_used: ['bing'],
  }));
}

function paidEngine(impl: (query: string) => Promise<RawSearchResult[]> = async () => [
  raw('next framework guide', 'https://kagi.example/guide', 'next framework guide'),
  raw('next framework reference', 'https://kagi.example/reference', 'next framework reference'),
]): { engine: SearchEngine; search: ReturnType<typeof vi.fn> } {
  const search = vi.fn(impl);
  return { engine: { name: 'kagi', search }, search };
}

interface SidecarOptions {
  sidecar?: () => StageResult<SearchOutput> | Promise<StageResult<SearchOutput>>;
  paidRows?: RawSearchResult[];
  paidError?: Error;
}

function sidecar(options: SidecarOptions = {}): MockProvider {
  return provider('searxng', async (input, ctx) => {
    const paid = ctx.engines.find((engine) => engine.name === 'kagi');
    if (paid) {
      const queries = Array.isArray(input.query) ? input.query : [input.query];
      const rows: RawSearchResult[] = [];
      for (const query of queries) {
        try {
          rows.push(...await paid.search(query, { maxResults: input.max_results ?? 10 }));
        } catch (error) {
          return fail(error instanceof Error ? error.message : String(error));
        }
      }
      const included = input.include_domains?.length
        ? rows.filter((row) => input.include_domains!.some((domain) => {
            const host = new URL(row.url).hostname;
            return host === domain || host.endsWith(`.${domain}`);
          }))
        : rows;
      return ok({
        results: included.map((row) => ({ ...row })),
        engines_used: included.length ? ['kagi'] : [],
        query: Array.isArray(input.query) ? input.query[0] : input.query,
      });
    }
    if (options.sidecar) return options.sidecar();
    return ok({ results: [], engines_used: ['searxng'] });
  });
}

function hybrid(core: MockProvider, sx: MockProvider, paid?: { engine: SearchEngine; ready: () => boolean }, available = true): HybridSearchProvider {
  return new HybridSearchProvider(core, sx, available, paid);
}

describe('HybridSearchProvider Kagi last step', () => {
  it('does not call a paid engine for a strong free answer', async () => {
    const paid = paidEngine();
    const sx = sidecar();
    const out = await hybrid(strongCore(), sx, { engine: paid.engine, ready: () => true }).search(
      { query: 'alpha beta gamma' }, context(),
    );
    expect(out.ok).toBe(true);
    expect(paid.search).not.toHaveBeenCalled();
    expect(sx.search).not.toHaveBeenCalled();
  });

  it('keeps a free row that answers the query above Kagi leftovers, and weak rows last', async () => {
    const core = weakCore({ results: [
      result('Online Shopping', 'https://next.co.uk/', 1),
      result('next framework handbook', 'https://free.example/handbook', 0.9),
    ] });
    const rows = [1, 2, 3, 4].map((n) => raw(`next framework page ${n}`, `https://kagi.example/${n}`));
    const paid = paidEngine(async () => rows);
    const run = async (max_results: number) => {
      const out = await hybrid(core, sidecar(), { engine: paid.engine, ready: () => true }, false)
        .search({ query: 'next framework', max_results }, context());
      return out.ok ? out.data.results.map((r) => r.url) : [];
    };
    expect(await run(3)).toContain('https://free.example/handbook');
    expect((await run(10)).at(-1)).toBe('https://next.co.uk/');
  });

  it('does not hand the sidecar status to the Kagi call, so its warning is not on the answer', async () => {
    const sx = sidecar();
    const backendStatus = { isActive: false } as unknown as SearchContext['backendStatus'];
    await hybrid(weakCore(), sx, { engine: paidEngine().engine, ready: () => true }, false)
      .search({ query: 'next' }, { ...context(), backendStatus });
    expect(sx.search).toHaveBeenCalledTimes(1);
    expect((sx.search.mock.calls[0][1] as SearchContext).backendStatus).toBeUndefined();
  });

  it('does not pay for an image search or in cache mode', async () => {
    const paid = paidEngine();
    const provider = hybrid(weakCore({ results: [] }), sidecar(), { engine: paid.engine, ready: () => true });
    await provider.search({ query: 'next', category: 'images' }, context());
    await provider.search({ query: 'next', mode: 'cache' }, context());
    await provider.search({ query: 'next', mode: 'fast' as never }, context());
    await provider.search({ query: 'next', search_depth: 'ultra-fast' }, context());
    await provider.search({ query: 'next', search_depth: 'ultra-fast', search_engines: ['kagi'] }, context());
    expect(paid.search).not.toHaveBeenCalled();
  });

  it('leaves the answer deep-equal when Kagi is not ready', async () => {
    const make = (withPaid: boolean) => {
      const paid = paidEngine();
      const sx = sidecar();
      const core = weakCore();
      const provider = hybrid(core, sx, withPaid ? { engine: paid.engine, ready: () => false } : undefined, false);
      return provider.search({ query: 'next' }, context());
    };
    expect(await make(true)).toEqual(await make(false));
  });

  it.each(['missing', 'threw', 'failed', 'weak'] as const)('asks Kagi once when the sidecar is %s', async (kind) => {
    const paid = paidEngine();
    const sx = sidecar({
      sidecar: () => {
        if (kind === 'threw') throw new Error('sidecar down');
        if (kind === 'failed') return fail('sidecar failed');
        if (kind === 'weak') return ok({ results: [result('still unrelated', 'https://weak.example/')], engines_used: ['searxng'] });
        return ok({ results: [] });
      },
    });
    const out = await hybrid(weakCore(), sx, { engine: paid.engine, ready: () => true }, kind === 'missing' ? false : true)
      .search({ query: 'next' }, context());
    expect(out.ok).toBe(true);
    expect(paid.search).toHaveBeenCalledTimes(1);
    expect(sx.search).toHaveBeenCalledTimes(kind === 'missing' ? 1 : 2);
  });

  it('keeps the free answer and adds one Kagi warning when Kagi fails', async () => {
    const paid = paidEngine(async () => { throw new Error('Kagi returned 503'); });
    const out = await hybrid(weakCore(), sidecar(), { engine: paid.engine, ready: () => true }, false)
      .search({ query: 'next' }, context());
    expect(out.ok).toBe(true);
    if (!out.ok) return;
    expect(out.data.results.map((row) => row.url)).toEqual(['https://next.co.uk/']);
    expect(out.data.engine_warnings?.filter((warning) => warning.engine === 'kagi')).toEqual([
      { engine: 'kagi', code: 'http_503', message: 'Kagi returned 503' },
    ]);
    expect(out.data.fallback_signal).toContain('paid:weak_results');
    expect(out.data.warning).toContain('WIGOLO_SEARXNG_URL');
  });

  it('puts Kagi rows above weak free rows and respects max_results', async () => {
    const paid = paidEngine();
    const out = await hybrid(weakCore(), sidecar(), { engine: paid.engine, ready: () => true }, false)
      .search({ query: 'next', max_results: 3 }, context());
    expect(out.ok).toBe(true);
    if (!out.ok) return;
    expect(out.data.results.map((row) => row.url)).toEqual([
      'https://kagi.example/guide', 'https://kagi.example/reference', 'https://next.co.uk/',
    ]);
    expect(out.data.engines_used).toContain('kagi');

    const capped = await hybrid(weakCore(), sidecar(), { engine: paid.engine, ready: () => true }, false)
      .search({ query: 'next', max_results: 2 }, context());
    expect(capped.ok && capped.data.results).toHaveLength(2);
  });

  it('keeps answer citations on results that are actually shown', async () => {
    const free = result('Online Shopping', 'https://next.co.uk/', 1);
    const core = provider('core', () => ok({
      results: [free],
      answer: 'Free answer [1]',
      citations: [{ index: 1, ...free }],
    }));
    const paid = paidEngine(async () => [raw('next framework guide', 'https://kagi.example/guide', 'next framework guide')]);
    const out = await hybrid(core, sidecar(), { engine: paid.engine, ready: () => true }, false)
      .search({ query: 'next', format: 'answer', max_results: 1 }, context());
    expect(out.ok).toBe(true);
    if (!out.ok) return;
    const shown = new Set(out.data.results.map((row) => row.url));
    expect(shown).toEqual(new Set(['https://kagi.example/guide']));
    expect(out.data.citations?.length).toBeGreaterThan(0);
    expect(out.data.citations?.every((citation) => shown.has(citation.url))).toBe(true);
  });

  it('respects include_domains on the paid answer', async () => {
    const core = provider('core', () => ok({ results: [result('unrelated', 'https://wanted.com/weak', 1)] }));
    const paid = paidEngine(async () => [
      raw('next wanted guide', 'https://wanted.com/guide', 'next wanted guide'),
      raw('next other guide', 'https://other.com/guide', 'next other guide'),
    ]);
    const out = await hybrid(core, sidecar(), { engine: paid.engine, ready: () => true }, false)
      .search({ query: 'next', include_domains: ['wanted.com'] }, context());
    expect(out.ok).toBe(true);
    if (!out.ok) return;
    expect(out.data.results.length).toBeGreaterThan(0);
    expect(out.data.results.every((row) => new URL(row.url).hostname === 'wanted.com')).toBe(true);
  });

  it.each([
    { exact_match: false, expected: 'next' },
    { exact_match: true, expected: '"next"' },
  ])('sends the caller query once for query arrays (exact_match=$exact_match)', async ({ exact_match, expected }) => {
    const paid = paidEngine(async () => []);
    const core = weakCore();
    await hybrid(core, sidecar(), { engine: paid.engine, ready: () => true }, false)
      .search({ query: ['next', 'next guide'], exact_match }, context());
    expect(paid.search).toHaveBeenCalledTimes(1);
    expect(paid.search.mock.calls[0][0]).toBe(expected);
  });

  it('does not add a warning when the paid engine simply returns no rows', async () => {
    const paid = paidEngine(async () => []);
    const out = await hybrid(weakCore(), sidecar(), { engine: paid.engine, ready: () => true }, false)
      .search({ query: 'next' }, context());
    expect(out.ok).toBe(true);
    if (!out.ok) return;
    expect(out.data.engine_warnings?.filter((warning) => warning.engine === 'kagi') ?? []).toEqual([]);
    expect(out.data.fallback_signal).toContain('paid:weak_results');
  });

  it('recognizes partial-only results after the sidecar merge', async () => {
    const partial = result('alpha beta gamma', 'https://en.wikipedia.org/wiki/Alpha', 1);
    markPartialIndexRow(partial);
    const core = provider('core', () => ok({ results: [partial], engines_used: ['wikipedia'] }));
    const paid = paidEngine();
    const out = await hybrid(core, sidecar(), { engine: paid.engine, ready: () => true })
      .search({ query: 'alpha beta gamma' }, context());
    expect(out.ok).toBe(true);
    if (!out.ok) return;
    expect(paid.search).toHaveBeenCalledTimes(1);
    expect(out.data.fallback_signal).toContain('paid:partial_index_only');
  });

  it('warns rather than reporting an unknown engine when only kagi is named and not ready', async () => {
    const paid = paidEngine();
    const core = strongCore();
    const out = await hybrid(core, sidecar(), { engine: paid.engine, ready: () => false })
      .search({ query: 'alpha beta gamma', search_engines: ['kagi'] }, context());
    expect(out.ok).toBe(true);
    if (!out.ok) return;
    expect(paid.search).not.toHaveBeenCalled();
    expect(core.search.mock.calls[0][0].search_engines).toBeUndefined();
    expect(out.data.fallback_signal).toBeNull();
    expect(out.data.engine_warnings?.some((warning) => warning.engine === 'kagi' && /not set up/i.test(warning.message ?? ''))).toBe(true);
    expect(JSON.stringify(out.data)).not.toMatch(/unknown engine/i);
  });
});

describe('Kagi legacy search cache isolation', () => {
  const originalEnv = process.env;

  beforeEach(() => {
    process.env = { ...originalEnv };
    process.env.WIGOLO_KAGI_API_KEY = 'integration-test-key';
    process.env.WIGOLO_KAGI_DAILY_BUDGET_USD = '2';
    process.env.WIGOLO_KAGI_MONTHLY_BUDGET_USD = '10';
    process.env.VALIDATE_LINKS = '0';
    resetConfig();
    _resetKagiForTest();
    initDatabase(':memory:');
  });

  afterEach(() => {
    closeDatabase();
    _resetKagiForTest();
    vi.unstubAllGlobals();
    process.env = originalEnv;
    resetConfig();
  });

  it('does not store a Kagi answer in the search cache', async () => {
    const fetchMock = vi.fn(async (url: string | URL | Request) => {
      if (String(url) === 'https://kagi.com/api/v1/search') {
        return new Response(JSON.stringify({ data: { search: [{
          title: 'Kagi integration result',
          url: 'https://kagi-integration.example/result',
          snippet: 'integration kagi result',
        }] } }), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      throw new Error(`unexpected network request: ${String(url)}`);
    });
    vi.stubGlobal('fetch', fetchMock);

    const core = provider('core', () => ok({
      status: 'failed', reason: 'all_engines_failed', warning: 'all engines failed',
      engine_telemetry: [{ name: 'bing', latency_ms: 1, result_count: 0, outcome: 'error', dedup_kept: 0 }],
    }));
    const hybridProvider = new HybridSearchProvider(
      core,
      new LegacySearxngProvider(),
      false,
      { engine: new KagiEngine(), ready: () => true },
    );
    const out = await hybridProvider.search(
      { query: 'integration kagi', include_content: false, max_results: 2 },
      context(),
    );
    expect(out.ok).toBe(true);
    if (!out.ok) return;
    expect(out.data.results.some((row) => row.url === 'https://kagi-integration.example/result')).toBe(true);
    expect(out.data.status).not.toBe('failed');
    expect(out.data.warning ?? '').not.toContain('all engines failed');
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const count = getDatabase().prepare('SELECT COUNT(*) AS n FROM search_cache').get() as { n: number };
    expect(count.n).toBe(0);
  });
});
