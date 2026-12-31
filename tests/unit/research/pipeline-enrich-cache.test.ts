import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { SearchEngine, RawSearchResult, ResearchInput } from '../../../src/types.js';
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

const cacheWriteMock = vi.fn();
vi.mock('../../../src/cache/store.js', () => ({
  cacheContent: (...args: unknown[]) => cacheWriteMock(...args),
  normalizeUrl: vi.fn((url: string) => url),
}));

const embedState = { available: false, embedAsync: vi.fn() };
vi.mock('../../../src/embedding/embed.js', () => ({
  getEmbeddingService: () => ({
    isAvailable: () => embedState.available,
    embedAsync: embedState.embedAsync,
  }),
}));

const enrichState: {
  hit: { markdown: string; cachedAt: string; stale: boolean; title?: string } | null;
  lookup: ReturnType<typeof vi.fn>;
} = { hit: null, lookup: vi.fn() };
vi.mock('../../../src/search/enrich-cache.js', () => ({
  lookupEnrichmentCache: (url: string, opts: { temporal: boolean }) =>
    enrichState.lookup(url, opts) ?? null,
}));

const { runResearchPipeline } = await import('../../../src/research/pipeline.js');

function resultsFor(urls: string[]): RawSearchResult[] {
  return urls.map((url, i) => ({
    title: `FTS5 vs vector DB article ${i}`,
    url,
    snippet: 'SQLite FTS5 versus a dedicated vector database tradeoffs.',
    relevance_score: 0.95 - i * 0.01,
    engine: 'stub',
  }));
}

function stubEngine(results: RawSearchResult[]): SearchEngine {
  return { name: 'stub', search: vi.fn().mockResolvedValue(results) } as unknown as SearchEngine;
}

function spyRouter(): SmartRouter {
  return {
    fetch: vi.fn(async (url: string) => ({
      url,
      finalUrl: url,
      html: '<html><body><p>content</p></body></html>',
      contentType: 'text/html' as const,
      statusCode: 200,
      method: 'http' as const,
      headers: {},
    })),
  } as unknown as SmartRouter;
}

const EVERGREEN_Q = 'SQLite FTS5 vs dedicated vector database tradeoffs';
const TEMPORAL_Q = 'latest SQLite FTS5 vector database news';

describe('research source gathering — enrichment cache', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    enrichState.hit = null;
    enrichState.lookup = vi.fn(() => enrichState.hit);
    embedState.available = false;
  });

  it('serves a cache hit without router fetch, stamps provenance, skips embedding + cache write', async () => {
    enrichState.hit = { markdown: ON_TOPIC, cachedAt: '2026-11-30T09:00:00.000Z', stale: false };
    embedState.available = true;
    const url = 'https://example.com/articles/fts5-vs-vector-0';
    const router = spyRouter();
    const input: ResearchInput = { question: EVERGREEN_Q, depth: 'quick' };

    const result = await runResearchPipeline(input, [stubEngine(resultsFor([url]))], router);

    expect(router.fetch).not.toHaveBeenCalled();
    expect(enrichState.lookup).toHaveBeenCalledWith(url, { temporal: false });
    const src = result.sources.find((s) => s.url === url);
    expect(src).toBeDefined();
    expect(src!.content_cached).toBe(true);
    expect(src!.content_cached_at).toBe('2026-11-30T09:00:00.000Z');
    expect(src!.content_stale).toBeUndefined();
    expect(embedState.embedAsync).not.toHaveBeenCalled();
    expect(cacheWriteMock).not.toHaveBeenCalled();
  });

  it('propagates stale flag on an evergreen stale serve', async () => {
    enrichState.hit = { markdown: ON_TOPIC, cachedAt: '2026-11-28T09:00:00.000Z', stale: true };
    const url = 'https://example.com/articles/fts5-vs-vector-0';
    const router = spyRouter();

    const result = await runResearchPipeline(
      { question: EVERGREEN_Q, depth: 'quick' },
      [stubEngine(resultsFor([url]))],
      router,
    );

    expect(result.sources.find((s) => s.url === url)!.content_stale).toBe(true);
  });

  it('temporal question asks the temporal tier', async () => {
    const url = 'https://example.com/articles/fts5-vs-vector-0';
    const router = spyRouter();

    await runResearchPipeline(
      { question: TEMPORAL_Q, depth: 'quick' },
      [stubEngine(resultsFor([url]))],
      router,
    );

    expect(enrichState.lookup).toHaveBeenCalledWith(url, expect.objectContaining({ temporal: true }));
  });

  it('force_refresh skips the lookup and fetches every source live', async () => {
    const url = 'https://example.com/articles/fts5-vs-vector-0';
    enrichState.hit = { markdown: ON_TOPIC, cachedAt: 'x', stale: false };
    const router = spyRouter();

    const result = await runResearchPipeline(
      { question: EVERGREEN_Q, depth: 'quick', force_refresh: true },
      [stubEngine(resultsFor([url]))],
      router,
    );

    expect(enrichState.lookup).not.toHaveBeenCalled();
    expect(router.fetch).toHaveBeenCalled();
    expect(router.fetch).toHaveBeenCalledWith(expect.any(String), expect.objectContaining({ waitForHost: true })); // fork: 429
    expect(result.sources.find((s) => s.url === url)!.content_cached).toBeUndefined();
  });

  it('cache serve prefers the stored row title over the SERP title (fresh path parity)', async () => {
    // The fresh path returns `extraction.title || result.title`; the row's
    // stored title IS the extraction title, so a cache serve must not show a
    // worse title than the live fetch it replaced (final review minor, sync).
    enrichState.hit = {
      markdown: ON_TOPIC,
      cachedAt: '2026-11-30T09:00:00.000Z',
      stale: false,
      title: 'Stored Page Title',
    };
    const url = 'https://example.com/articles/fts5-vs-vector-0';
    const router = spyRouter();

    const result = await runResearchPipeline(
      { question: EVERGREEN_Q, depth: 'quick' },
      [stubEngine(resultsFor([url]))],
      router,
    );

    expect(result.sources.find((s) => s.url === url)!.title).toBe('Stored Page Title');
  });

  it('cache serve with a blank stored title falls back to the SERP title', async () => {
    enrichState.hit = { markdown: ON_TOPIC, cachedAt: '2026-11-30T09:00:00.000Z', stale: false, title: '' };
    const url = 'https://example.com/articles/fts5-vs-vector-0';
    const router = spyRouter();

    const result = await runResearchPipeline(
      { question: EVERGREEN_Q, depth: 'quick' },
      [stubEngine(resultsFor([url]))],
      router,
    );

    expect(result.sources.find((s) => s.url === url)!.title).toBe('FTS5 vs vector DB article 0');
  });

  it('miss falls through to the live path unchanged', async () => {
    enrichState.hit = null;
    embedState.available = true;
    const url = 'https://example.com/articles/fts5-vs-vector-0';
    const router = spyRouter();

    const result = await runResearchPipeline(
      { question: EVERGREEN_Q, depth: 'quick' },
      [stubEngine(resultsFor([url]))],
      router,
    );

    expect(router.fetch).toHaveBeenCalled();
    expect(result.sources.find((s) => s.url === url)!.content_cached).toBeUndefined();
    expect(embedState.embedAsync).toHaveBeenCalled();
    expect(cacheWriteMock).toHaveBeenCalled();
  });
});
