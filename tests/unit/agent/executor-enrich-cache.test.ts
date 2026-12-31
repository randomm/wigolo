// Agent source gathering reads the enrichment cache like research does, and
// refuses URLs the SSRF guard rejects before any cache or network access.
// WHY: the agent fetched every search hit live while search and research served
// eligible url_cache rows; the router also never checked the literal URL.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AgentPlan } from '../../../src/agent/planner.js';
import type { RawSearchResult, SearchEngine } from '../../../src/types.js';
import type { SmartRouter } from '../../../src/fetch/router.js';

const LONG = 'x'.repeat(35000);

const extractMock = vi.fn();
vi.mock('../../../src/providers/extract-provider.js', () => ({
  getExtractProvider: vi.fn(async () => ({ name: 'v1' as const, extract: extractMock })),
  _resetExtractProviderForTest: vi.fn(),
}));

const cacheWriteMock = vi.fn();
vi.mock('../../../src/cache/store.js', () => ({
  cacheContent: (...args: unknown[]) => cacheWriteMock(...args),
  normalizeUrl: vi.fn((url: string) => url),
}));

const lookupMock = vi.fn();
vi.mock('../../../src/search/enrich-cache.js', () => ({
  lookupEnrichmentCache: (url: string, opts: { temporal?: boolean }) => lookupMock(url, opts) ?? null,
}));

const { executeAgentPlan } = await import('../../../src/agent/executor.js');

const BUDGET = { maxPages: 5, deadlineMs: Date.now() + 60_000 };
const PUBLIC_URL = 'https://docs.example.org/page';

function plan(over: Partial<AgentPlan> = {}): AgentPlan {
  return { searches: [], urls: [PUBLIC_URL], notes: '', samplingUsed: false, ...over };
}

function liveRouter(): SmartRouter {
  return {
    fetch: vi.fn(async (url: string) => ({
      url,
      finalUrl: url,
      html: '<html><body><h1>Live</h1></body></html>',
      contentType: 'text/html',
      statusCode: 200,
      method: 'http',
      headers: {},
    })),
  } as unknown as SmartRouter;
}

const HIT = {
  markdown: '# Cached\n\nServed from the cache.',
  title: 'Cached title',
  cachedAt: '2026-12-20 10:00:00',
  stale: false,
  rawHtml: '<html><body><table><tr><td>cached</td></tr></table></body></html>',
};

beforeEach(() => {
  vi.clearAllMocks();
  lookupMock.mockReset();
  extractMock.mockResolvedValue({
    title: 'Fresh title',
    markdown: '# Fresh\n\nFetched live.',
    metadata: {},
    links: [],
    images: [],
    extractor: 'defuddle',
  });
});

afterEach(() => {
  vi.useRealTimers();
});

describe('agent enrichment cache read', () => {
  it('serves a hit without calling the router and carries the fresh-source fields', async () => {
    lookupMock.mockReturnValue(HIT);
    const router = liveRouter();
    const res = await executeAgentPlan(plan(), [], router, BUDGET, 'compare table layouts');
    expect(router.fetch).not.toHaveBeenCalled();
    const src = res.sources[0];
    expect(src).toMatchObject({
      url: PUBLIC_URL,
      title: 'Cached title',
      markdown_content: HIT.markdown,
      rawHtml: HIT.rawHtml,
      fetched: true,
      content_cached: true,
      content_cached_at: HIT.cachedAt,
    });
    expect(src).not.toHaveProperty('content_stale');
  });

  it('flags a stale-within-grace serve with content_stale', async () => {
    lookupMock.mockReturnValue({ ...HIT, stale: true });
    const res = await executeAgentPlan(plan(), [], liveRouter(), BUDGET, 'compare table layouts');
    expect(res.sources[0]).toMatchObject({ content_cached: true, content_stale: true });
  });

  it('passes temporal=true when the prompt has temporal intent', async () => {
    lookupMock.mockReturnValue(null);
    await executeAgentPlan(plan(), [], liveRouter(), BUDGET, 'latest release notes for the database');
    expect(lookupMock).toHaveBeenCalledWith(PUBLIC_URL, { temporal: true });
  });

  it('passes temporal=true when a planned search has temporal intent', async () => {
    lookupMock.mockReturnValue(null);
    await executeAgentPlan(
      plan({ searches: ['database news this week'], urls: [PUBLIC_URL] }),
      [],
      liveRouter(),
      BUDGET,
      'database overview',
    );
    expect(lookupMock).toHaveBeenCalledWith(PUBLIC_URL, { temporal: true });
  });

  it('passes temporal=false for an evergreen prompt', async () => {
    lookupMock.mockReturnValue(null);
    await executeAgentPlan(plan(), [], liveRouter(), BUDGET, 'how sqlite stores indexes');
    expect(lookupMock).toHaveBeenCalledWith(PUBLIC_URL, { temporal: false });
  });

  it('never reads the cache when force_refresh is set', async () => {
    const router = liveRouter();
    const res = await executeAgentPlan(plan(), [], router, BUDGET, 'x', undefined, {
      forceRefresh: true,
    });
    expect(lookupMock).not.toHaveBeenCalled();
    expect(router.fetch).toHaveBeenCalledTimes(1);
    expect(router.fetch).toHaveBeenCalledWith(expect.any(String), expect.objectContaining({ waitForHost: true })); // fork: 429
    expect(res.sources[0].content_cached).toBeUndefined();
  });

  it('fetches live when a schema is requested and the row has no raw HTML', async () => {
    lookupMock.mockReturnValue({ ...HIT, rawHtml: '' });
    const router = liveRouter();
    const res = await executeAgentPlan(plan(), [], router, BUDGET, 'x', undefined, {
      schemaRequested: true,
    });
    expect(router.fetch).toHaveBeenCalledTimes(1);
    expect(res.sources[0].content_cached).toBeUndefined();
  });

  it('still serves a row without raw HTML when no schema is requested', async () => {
    lookupMock.mockReturnValue({ ...HIT, rawHtml: '' });
    const router = liveRouter();
    const res = await executeAgentPlan(plan(), [], router, BUDGET, 'x');
    expect(router.fetch).not.toHaveBeenCalled();
    expect(res.sources[0].content_cached).toBe(true);
  });

  it('caps a served body at the 30000-char fresh-path limit', async () => {
    lookupMock.mockReturnValue({ ...HIT, markdown: LONG });
    const res = await executeAgentPlan(plan(), [], liveRouter(), BUDGET, 'x');
    expect(res.sources[0].markdown_content).toHaveLength(30000);
  });

  it('marks a clipped live body as enrichTruncated when caching it', async () => {
    lookupMock.mockReturnValue(null);
    extractMock.mockResolvedValueOnce({
      title: 'Long', markdown: LONG, metadata: {}, links: [], images: [], extractor: 'defuddle',
    });
    await executeAgentPlan(plan(), [], liveRouter(), BUDGET, 'x');
    expect(cacheWriteMock).toHaveBeenCalledTimes(1);
    expect(cacheWriteMock.mock.calls[0][2]).toEqual({ enrichTruncated: true });
  });

  it('does not mark a short live body as truncated', async () => {
    lookupMock.mockReturnValue(null);
    await executeAgentPlan(plan(), [], liveRouter(), BUDGET, 'x');
    expect(cacheWriteMock.mock.calls[0][2]).toBeUndefined();
  });
});

describe('agent SSRF guard on fetched URLs', () => {
  it('refuses a metadata-range literal URL before cache or network', async () => {
    lookupMock.mockReturnValue(HIT);
    const router = liveRouter();
    const res = await executeAgentPlan(
      plan({ urls: ['http://169.254.169.254/latest/meta-data/'] }),
      [],
      router,
      BUDGET,
      'x',
    );
    expect(router.fetch).not.toHaveBeenCalled();
    expect(lookupMock).not.toHaveBeenCalled();
    const src = res.sources[0];
    expect(src.fetched).toBe(false);
    expect(src.fetch_error).toMatch(/\S/);
  });

  it('refuses a private-range URL that came from a search result', async () => {
    const hits: RawSearchResult[] = [
      { title: 't', url: 'http://10.0.0.5/internal', snippet: 's', relevance_score: 1, engine: 'stub' } as RawSearchResult,
    ];
    const engine = { name: 'stub', search: vi.fn().mockResolvedValue(hits) } as unknown as SearchEngine;
    lookupMock.mockReturnValue(null);
    const router = liveRouter();
    const res = await executeAgentPlan(
      plan({ searches: ['local secrets'], urls: [] }),
      [engine],
      router,
      BUDGET,
      'x',
    );
    expect(router.fetch).not.toHaveBeenCalled();
    expect(res.sources.find((s) => s.url === 'http://10.0.0.5/internal')?.fetched).toBe(false);
  });
});

describe('agent fetch timeout', () => {
  it('aborts the router fetch when the timer fires and reports fetch timeout', async () => {
    vi.useFakeTimers();
    lookupMock.mockReturnValue(null);
    let seenSignal: AbortSignal | undefined;
    const router = {
      fetch: vi.fn((_url: string, opts: { signal?: AbortSignal }) => {
        seenSignal = opts.signal;
        // Rejects only on abort, like a real request that honours its signal.
        return new Promise((_resolve, reject) => {
          opts.signal?.addEventListener('abort', () => reject(new Error('aborted')));
        });
      }),
    } as unknown as SmartRouter;

    const pending = executeAgentPlan(plan(), [], router, {
      maxPages: 1,
      deadlineMs: Date.now() + 60_000,
    }, 'x');
    await vi.advanceTimersByTimeAsync(15_000);
    const res = await pending;

    expect(seenSignal?.aborted).toBe(true);
    expect(res.sources[0]).toMatchObject({ fetched: false, fetch_error: 'fetch timeout' });
  });
});
