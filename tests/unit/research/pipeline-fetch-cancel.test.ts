// A source fetch that runs past its 15 s timer is cancelled, not left running.
// WHY: Promise.race stops waiting at the timer, but the fetch (possibly a whole
// browser render) kept going. The fetch now gets the abort signal, and the
// timer aborts it. The sub-query fan-out passes its branch signal to engines.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { SearchEngine, RawSearchResult, ResearchInput } from '../../../src/types.js';
import type { SmartRouter } from '../../../src/fetch/router.js';

vi.mock('../../../src/providers/extract-provider.js', () => ({
  getExtractProvider: vi.fn(async () => ({
    name: 'v1' as const,
    extract: vi.fn().mockResolvedValue({
      title: 'T',
      markdown: 'body',
      metadata: {},
      links: [],
      images: [],
      extractor: 'defuddle' as const,
    }),
  })),
  _resetExtractProviderForTest: vi.fn(),
}));

vi.mock('../../../src/cache/store.js', () => ({
  cacheContent: vi.fn(),
  normalizeUrl: vi.fn((url: string) => url),
}));

const { runResearchPipeline } = await import('../../../src/research/pipeline.js');

const RESULTS: RawSearchResult[] = [
  { title: 'Slow', url: 'https://slow.example/1', snippet: 's', relevance_score: 1, engine: 'stub' },
];

function stubEngine(seen: unknown[] = []): SearchEngine {
  return {
    name: 'stub',
    search: vi.fn(async (_q: string, options?: unknown) => {
      seen.push(options);
      return RESULTS;
    }),
  };
}

const INPUT: ResearchInput = { question: 'q', depth: 'quick' };

describe('research fetch cancellation', () => {
  beforeEach(() => {
    // Only the timers the fetch timeout uses are faked; I/O stays real.
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.clearAllMocks();
  });

  it('a fetch that outlives its 15 s timer is aborted and the source records fetch timeout', async () => {
    const signals: AbortSignal[] = [];
    const router = {
      fetch: vi.fn((_url: string, opts?: { signal?: AbortSignal }) => new Promise((_resolve, reject) => {
        if (opts?.signal) signals.push(opts.signal);
        // Like a real cancelled fetch: it rejects once told to stop.
        opts?.signal?.addEventListener('abort', () => reject(new Error('aborted by caller')));
      })),
    } as unknown as SmartRouter;

    const run = runResearchPipeline(INPUT, [stubEngine()], router);
    // Let the pipeline reach the fetch, then pass the fetch timer.
    let settled = false;
    void run.then(() => (settled = true), () => (settled = true));
    for (let i = 0; i < 200 && !settled; i++) {
      await vi.advanceTimersByTimeAsync(1_000);
      await new Promise((r) => setImmediate(r));
    }
    const out = await run;

    expect(router.fetch).toHaveBeenCalled();
    expect(signals.length).toBeGreaterThan(0);
    expect(signals.every((s) => s.aborted)).toBe(true);
    const src = out.sources.find((s) => s.url === 'https://slow.example/1');
    expect(src).toMatchObject({ fetched: false, fetch_error: 'fetch timeout' });
  });

  it('the sub-query fan-out passes its branch signal to the engines', async () => {
    const seen: unknown[] = [];
    const router = {
      fetch: vi.fn(async (url: string) => ({
        url, finalUrl: url, html: '<html></html>', contentType: 'text/html',
        statusCode: 200, method: 'http' as const, headers: {},
      })),
    } as unknown as SmartRouter;
    await runResearchPipeline(INPUT, [stubEngine(seen)], router);
    expect(seen.length).toBeGreaterThan(0);
    for (const options of seen) {
      expect((options as { signal?: unknown }).signal).toBeInstanceOf(AbortSignal);
    }
  });
});
