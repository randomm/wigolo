import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('../../../src/cache/store.js', async (importOriginal) => ({
  normalizeUrl: (await importOriginal<typeof import('../../../src/cache/store.js')>()).normalizeUrl,
  getCachedContent: vi.fn(),
  getCachedContentByHash: vi.fn(),
  isExpired: vi.fn(),
}));

vi.mock('../../../src/tools/fetch.js', () => ({
  handleFetch: vi.fn(),
}));

vi.mock('../../../src/logger.js', () => ({
  createLogger: () => ({
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
  }),
}));

import { handleDiff, type DiffInput } from '../../../src/tools/diff.js';
import { handleFetch } from '../../../src/tools/fetch.js';
import { getCachedContent, getCachedContentByHash, isExpired } from '../../../src/cache/store.js';
import type { SmartRouter } from '../../../src/fetch/router.js';
import type { CachedContent, FetchOutput, StageResult } from '../../../src/types.js';

function makeCached(markdown: string, url = 'https://example.com/a'): CachedContent {
  return {
    id: 1,
    url,
    normalizedUrl: url,
    title: 'Example',
    markdown,
    rawHtml: '',
    metadata: '{}',
    links: '[]',
    images: '[]',
    fetchMethod: 'http',
    extractorUsed: 'defuddle',
    contentHash: 'a'.repeat(64),
    fetchedAt: new Date().toISOString(),
    expiresAt: null,
  };
}

function makeLiveFetch(url: string, markdown: string): StageResult<FetchOutput> {
  return {
    ok: true,
    data: {
      url,
      title: 'Example',
      markdown,
      metadata: {},
      links: [],
      images: [],
      cached: false,
    },
  };
}

describe('handleDiff', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(getCachedContent).mockReturnValue(null);
    vi.mocked(getCachedContentByHash).mockReturnValue(null);
    vi.mocked(isExpired).mockReturnValue(false);
  });

  describe('input validation', () => {
    it('returns error when neither markdown nor url supplied on either side', async () => {
      const r = await handleDiff({ old: {}, new: {} });
      expect(r.ok).toBe(false);
      if (!r.ok) {
        expect(r.error).toBe('invalid_input');
        expect(r.error_reason).toMatch(/old.*markdown|markdown.*url/i);
      }
    });

    it('returns error when old/new are missing entirely', async () => {
      const r = await handleDiff({});
      expect(r.ok).toBe(false);
      if (!r.ok) {
        expect(r.error).toBe('invalid_input');
      }
    });

    it('rejects invalid output mode', async () => {
      const r = await handleDiff({
        old: { markdown: 'a' },
        new: { markdown: 'b' },
        // @ts-expect-error — testing runtime rejection of bad enum
        output: 'bogus',
      });
      expect(r.ok).toBe(false);
      if (!r.ok) {
        expect(r.error_reason).toMatch(/output/i);
      }
    });
  });

  describe('markdown inputs', () => {
    it('reports changed=false for identical markdown', async () => {
      const r = await handleDiff({
        old: { markdown: '# Same\nsame body\n' },
        new: { markdown: '# Same\nsame body\n' },
        output: 'unified',
      });
      expect(r.ok).toBe(true);
      if (r.ok) {
        expect(r.data.changed).toBe(false);
        expect(r.data.summary).toEqual({
          added_lines: 0,
          removed_lines: 0,
          modified_lines: 0,
          total_changed_chars: 0,
        });
      }
    });

    // Why: the unified output must produce a usable git-style patch — that's
    // the entire reason callers pick this mode over `summary`.
    it('returns a unified diff string when output=unified', async () => {
      const r = await handleDiff({
        old: { markdown: 'one\ntwo\nthree\n' },
        new: { markdown: 'one\nTWO\nthree\n' },
        output: 'unified',
      });
      expect(r.ok).toBe(true);
      if (r.ok) {
        expect(r.data.changed).toBe(true);
        expect(r.data.unified_diff).toBeDefined();
        expect(r.data.unified_diff).toContain('-two');
        expect(r.data.unified_diff).toContain('+TWO');
        expect(r.data.hunks).toBeUndefined();
      }
    });

    it('returns structured hunks when output=hunks', async () => {
      const r = await handleDiff({
        old: { markdown: 'one\ntwo\nthree\n' },
        new: { markdown: 'one\nTWO\nthree\n' },
        output: 'hunks',
      });
      expect(r.ok).toBe(true);
      if (r.ok) {
        expect(r.data.changed).toBe(true);
        expect(Array.isArray(r.data.hunks)).toBe(true);
        expect(r.data.hunks!.length).toBeGreaterThan(0);
        expect(r.data.unified_diff).toBeUndefined();
        const allKnownTypes = r.data.hunks!.every(
          (h) => h.change_type === 'added' || h.change_type === 'removed' || h.change_type === 'modified',
        );
        expect(allKnownTypes).toBe(true);
      }
    });

    it('returns only summary when output=summary', async () => {
      const r = await handleDiff({
        old: { markdown: 'one\ntwo\n' },
        new: { markdown: 'one\nTWO\nthree\n' },
        output: 'summary',
      });
      expect(r.ok).toBe(true);
      if (r.ok) {
        expect(r.data.changed).toBe(true);
        expect(r.data.unified_diff).toBeUndefined();
        expect(r.data.hunks).toBeUndefined();
        expect(r.data.summary!.added_lines + r.data.summary!.modified_lines).toBeGreaterThan(0);
      }
    });

    // Tool-boundary regression — granularity='word' returns
    // word-scoped hunks (not line-grouped). Mirrors the engine-level word
    // test so the dispatch at the handler stays honest.
    it('returns word-scoped hunks when granularity=word', async () => {
      const oldMd = 'The quick brown fox jumps over the lazy dog.';
      const newMd = 'The quick brown CAT jumps over the lazy dog.';

      const wordR = await handleDiff({
        old: { markdown: oldMd },
        new: { markdown: newMd },
        output: 'hunks',
        granularity: 'word',
      });
      const lineR = await handleDiff({
        old: { markdown: oldMd },
        new: { markdown: newMd },
        output: 'hunks',
        granularity: 'line',
      });
      expect(wordR.ok).toBe(true);
      expect(lineR.ok).toBe(true);
      if (!wordR.ok || !lineR.ok) return;

      const wordChars = wordR.data.hunks!.reduce((acc, h) => acc + h.before.length, 0);
      const lineChars = lineR.data.hunks!.reduce((acc, h) => acc + h.before.length, 0);
      // Word granularity must produce strictly tighter hunks than line.
      expect(wordChars).toBeLessThan(lineChars);
    });

    it('walks H1/H2/H3 section boundaries when granularity=section', async () => {
      const oldMd = [
        '# Top',
        'unchanged top',
        '## A',
        'old A body',
        '### A.1',
        'old A.1 body',
        '## B',
        'unchanged B',
      ].join('\n');
      const newMd = [
        '# Top',
        'unchanged top',
        '## A',
        'new A body',
        '### A.1',
        'new A.1 body',
        '## B',
        'unchanged B',
      ].join('\n');

      const r = await handleDiff({
        old: { markdown: oldMd },
        new: { markdown: newMd },
        output: 'hunks',
        granularity: 'section',
      });
      expect(r.ok).toBe(true);
      if (r.ok) {
        const titles = r.data.hunks!.map((h) => h.section_title);
        expect(titles).toContain('A');
        expect(titles).toContain('A.1');
        // Top + B unchanged
        expect(titles).not.toContain('B');
      }
    });
  });

  describe('URL inputs resolving via cache', () => {
    it('reads cached markdown when old.url is supplied', async () => {
      vi.mocked(getCachedContent).mockImplementation((url: string) => {
        if (url === 'https://example.com/a') {
          return {
            id: 1,
            url,
            normalizedUrl: 'https://example.com/a',
            title: 'a',
            markdown: 'cached old body\n',
            rawHtml: '',
            metadata: '{}',
            links: '[]',
            images: '[]',
            fetchMethod: 'http',
            extractorUsed: 'defuddle',
            contentHash: 'abc',
            fetchedAt: new Date().toISOString(),
            expiresAt: null,
          };
        }
        return null;
      });
      vi.mocked(isExpired).mockReturnValue(false);

      const r = await handleDiff({
        old: { url: 'https://example.com/a' },
        new: { markdown: 'cached new body\n' },
        output: 'unified',
      });

      expect(r.ok).toBe(true);
      if (r.ok) {
        expect(r.data.changed).toBe(true);
        expect(r.data.unified_diff).toContain('-cached old body');
        expect(r.data.unified_diff).toContain('+cached new body');
      }
    });

    // Why: cache miss must produce a structured error — silent re-fetch from
    // network would surprise callers who explicitly chose URL form to avoid
    // hitting the network.
    it('returns cache_miss error when URL is not cached', async () => {
      vi.mocked(getCachedContent).mockReturnValue(null);
      const r = await handleDiff({
        old: { url: 'https://example.com/uncached' },
        new: { markdown: 'something\n' },
        output: 'unified',
      });
      expect(r.ok).toBe(false);
      if (!r.ok) {
        expect(r.error).toBe('cache_miss');
        expect(r.error_reason).toContain('https://example.com/uncached');
      }
    });

    // Why: `normalizeUrl` -> `new URL(url)` throws on malformed input. Without
    // pre-validation that throw bubbles past the side-resolver and reaches the
    // top-level handler as an opaque crash instead of a structured envelope.
    // Callers must always see `{ ok: false, error: 'invalid_input', ... }` for
    // bad input rather than an unhandled exception.
    it('returns invalid_input envelope when old.url is malformed', async () => {
      const r = await handleDiff({
        old: { url: 'not-a-valid-url' },
        new: { markdown: 'whatever\n' },
        output: 'unified',
      });
      expect(r.ok).toBe(false);
      if (!r.ok) {
        expect(r.error).toBe('invalid_input');
        expect(r.error_reason).toMatch(/old\.url/i);
        expect(r.error_reason).toContain('not-a-valid-url');
      }
      // `getCachedContent` must NOT be invoked when the URL is malformed —
      // the pre-validation gate has to stop it before normalizeUrl can throw.
      expect(getCachedContent).not.toHaveBeenCalled();
    });

    it('returns invalid_input envelope when new.url is malformed', async () => {
      const r = await handleDiff({
        old: { markdown: 'a\n' },
        new: { url: 'http://' },
        output: 'unified',
      });
      expect(r.ok).toBe(false);
      if (!r.ok) {
        expect(r.error).toBe('invalid_input');
        expect(r.error_reason).toMatch(/new\.url/i);
      }
    });

    it('treats expired cache entries as a miss', async () => {
      vi.mocked(getCachedContent).mockReturnValue({
        id: 1,
        url: 'https://example.com/stale',
        normalizedUrl: 'https://example.com/stale',
        title: 's',
        markdown: 'stale\n',
        rawHtml: '',
        metadata: '{}',
        links: '[]',
        images: '[]',
        fetchMethod: 'http',
        extractorUsed: 'defuddle',
        contentHash: 'old',
        fetchedAt: new Date().toISOString(),
        expiresAt: new Date(Date.now() - 1000).toISOString(),
      });
      vi.mocked(isExpired).mockReturnValue(true);
      const r = await handleDiff({
        old: { url: 'https://example.com/stale' },
        new: { markdown: 'something\n' },
        output: 'unified',
      });
      expect(r.ok).toBe(false);
      if (!r.ok) {
        expect(r.error).toBe('cache_miss');
      }
    });
  });

  describe('content_hash inputs', () => {
    it('resolves content_hash on both old and new', async () => {
      const oldHash = 'a'.repeat(64);
      const newHash = 'b'.repeat(64);
      vi.mocked(getCachedContentByHash).mockImplementation((hash: string) => (
        hash === oldHash
          ? makeCached('cached old body\n', 'https://example.com/old')
          : makeCached('cached new body\n', 'https://example.com/new')
      ));

      const r = await handleDiff({
        old: { content_hash: oldHash },
        new: { content_hash: newHash },
        output: 'unified',
      });

      expect(r.ok).toBe(true);
      if (r.ok) {
        expect(r.data.changed).toBe(true);
        expect(r.data.unified_diff).toContain('-cached old body');
        expect(r.data.unified_diff).toContain('+cached new body');
      }
      expect(getCachedContentByHash).toHaveBeenCalledWith(oldHash);
      expect(getCachedContentByHash).toHaveBeenCalledWith(newHash);
    });

    it.each(['old', 'new'] as const)('rejects a malformed %s content_hash', async (side) => {
      const input: DiffInput = side === 'old'
        ? { old: { content_hash: 'not-a-hash' }, new: { markdown: 'B' } }
        : { old: { markdown: 'A' }, new: { content_hash: 'not-a-hash' } };

      const r = await handleDiff(input);

      expect(r.ok).toBe(false);
      if (!r.ok) {
        expect(r.error).toBe('invalid_input');
        expect(r.error_reason).toContain(`${side}.content_hash`);
      }
      expect(getCachedContentByHash).not.toHaveBeenCalled();
    });

    it('explains why an unknown or older content_hash cannot resolve', async () => {
      const r = await handleDiff({
        old: { content_hash: 'a'.repeat(64) },
        new: { markdown: 'B' },
      });

      expect(r.ok).toBe(false);
      if (!r.ok) {
        expect(r.error).toBe('cache_miss');
        expect(r.error_reason).toMatch(/latest copy of a page/);
        expect(r.error_reason).toMatch(/older version cannot be found/);
      }
    });

    it('gives markdown precedence over content_hash and url', async () => {
      const r = await handleDiff({
        old: { markdown: 'A', content_hash: 'bad', url: 'not-a-url' },
        new: { markdown: 'B' },
      });

      expect(r.ok).toBe(true);
      expect(getCachedContentByHash).not.toHaveBeenCalled();
      expect(getCachedContent).not.toHaveBeenCalled();
    });

    it('gives content_hash precedence over url', async () => {
      vi.mocked(getCachedContentByHash).mockReturnValue(makeCached('from hash'));
      const r = await handleDiff({
        old: { content_hash: 'a'.repeat(64), url: 'https://example.com/ignored' },
        new: { markdown: 'B' },
      });

      expect(r.ok).toBe(true);
      expect(getCachedContentByHash).toHaveBeenCalledWith('a'.repeat(64));
      expect(getCachedContent).not.toHaveBeenCalled();
    });
  });

  describe('live new-side resolution', () => {
    it.each(['omitted', 'same-url'] as const)('reads cached old body A before fetching live body B when new is %s', async (mode) => {
      const router = {} as SmartRouter;
      const url = 'https://example.com/a';
      vi.mocked(getCachedContent).mockReturnValue(makeCached('A'));
      vi.mocked(handleFetch).mockImplementation(async () => makeLiveFetch(url, 'B'));
      const input: DiffInput = mode === 'omitted'
        ? { old: { url } }
        : { old: { url }, new: { url } };

      const r = await handleDiff(input, router);

      expect(r.ok).toBe(true);
      if (r.ok) {
        expect(r.data.changed).toBe(true);
        expect(r.data.unified_diff).toContain('-A');
        expect(r.data.unified_diff).toContain('+B');
      }
      expect(handleFetch).toHaveBeenCalledWith(expect.objectContaining({ url, force_refresh: true }), router);
      expect(vi.mocked(getCachedContent).mock.invocationCallOrder[0]).toBeLessThan(
        vi.mocked(handleFetch).mock.invocationCallOrder[0],
      );
    });

    it('fetches live when new.url is a spelling variant of old.url', async () => {
      vi.mocked(getCachedContent).mockReturnValue(makeCached('A'));
      vi.mocked(handleFetch).mockResolvedValue(makeLiveFetch('https://example.com/a', 'B'));

      const r = await handleDiff(
        { old: { url: 'https://example.com/a' }, new: { url: 'https://www.EXAMPLE.com/a/?utm_source=x' } },
        {} as SmartRouter,
      );

      expect(handleFetch).toHaveBeenCalledTimes(1);
      expect(r.ok && r.data.changed).toBe(true);
    });

    it('fetches a different uncached new.url only when a router is available', async () => {
      const router = {} as SmartRouter;
      const oldUrl = 'https://example.com/old';
      const newUrl = 'https://example.com/new';
      vi.mocked(getCachedContent).mockImplementation((url: string) => (
        url === oldUrl ? makeCached('A', oldUrl) : null
      ));
      vi.mocked(handleFetch).mockImplementation(async () => makeLiveFetch(newUrl, 'B'));

      const live = await handleDiff({ old: { url: oldUrl }, new: { url: newUrl } }, router);
      expect(live.ok).toBe(true);
      if (live.ok) expect(live.data.changed).toBe(true);
      expect(handleFetch).toHaveBeenCalledWith(expect.objectContaining({ url: newUrl, force_refresh: true }), router);

      vi.clearAllMocks();
      vi.mocked(getCachedContent).mockImplementation((url: string) => (
        url === oldUrl ? makeCached('A', oldUrl) : null
      ));
      const cachedOnly = await handleDiff({ old: { url: oldUrl }, new: { url: newUrl } });
      expect(cachedOnly.ok).toBe(false);
      if (!cachedOnly.ok) expect(cachedOnly.error).toBe('cache_miss');
      expect(handleFetch).not.toHaveBeenCalled();
    });

    it('does not fetch when a different new.url is already cached', async () => {
      const router = {} as SmartRouter;
      vi.mocked(getCachedContent).mockImplementation((url: string) => makeCached(
        url.endsWith('/old') ? 'A' : 'B',
        url,
      ));

      const r = await handleDiff({
        old: { url: 'https://example.com/old' },
        new: { url: 'https://example.com/new' },
      }, router);

      expect(r.ok).toBe(true);
      expect(handleFetch).not.toHaveBeenCalled();
    });

    it('keeps an expired old cache entry as cache_miss without fetching', async () => {
      const router = {} as SmartRouter;
      vi.mocked(getCachedContent).mockReturnValue(makeCached('stale'));
      vi.mocked(isExpired).mockReturnValue(true);

      const r = await handleDiff({ old: { url: 'https://example.com/a' } }, router);

      expect(r.ok).toBe(false);
      if (!r.ok) expect(r.error).toBe('cache_miss');
      expect(handleFetch).not.toHaveBeenCalled();
    });

    it('passes a live fetch failure through as a diff failure', async () => {
      const router = {} as SmartRouter;
      vi.mocked(getCachedContent).mockReturnValue(makeCached('A'));
      vi.mocked(handleFetch).mockResolvedValue({
        ok: false,
        error: 'invalid_url',
        error_reason: 'target refused by SSRF guard',
        stage: 'fetch',
        hint: 'Use an allowed URL',
      });

      const r = await handleDiff({ old: { url: 'https://example.com/a' } }, router);

      expect(r.ok).toBe(false);
      if (!r.ok) {
        expect(r.error).toBe('invalid_url');
        expect(r.error_reason).toBe('target refused by SSRF guard');
        expect(r.stage).toBe('diff');
        expect(r.hint).toBe('Use an allowed URL');
      }
    });
  });

  describe('size cap', () => {
    // Why: the spec mandates a `truncated: true` signal when the LCS cap is
    // hit, never a silent degrade. Without this, a 20k-line page would
    // produce a wrong-but-plausible "0 lines added" envelope.
    it('sets truncated:true and falls back to summary shape when over the line cap', async () => {
      const huge = Array.from({ length: 6000 }, (_, i) => `line ${i}`).join('\n');
      const huge2 = Array.from({ length: 6000 }, (_, i) => `line ${i} v2`).join('\n');
      const r = await handleDiff({
        old: { markdown: huge },
        new: { markdown: huge2 },
        output: 'unified',
      });
      expect(r.ok).toBe(true);
      if (r.ok) {
        expect(r.data.truncated).toBe(true);
        expect(r.data.changed).toBe(true);
        expect(r.data.summary).toBeDefined();
      }
    });

    // PR #89 sec+perf reviewers (HIGH): callers can pass markdown whose
    // token count blows past the safe LCS table size even when line count
    // is well under DIFF_LINE_CAP. The tool boundary MUST return a
    // structured envelope with `truncated:true`, never crash. This pins
    // the integration: input → handleDiff → envelope with truncation.
    it('returns truncated:true (never throws) for oversized word-granularity input', async () => {
      // ~60 tokens/line × 1000 lines = 60k tokens — over DIFF_TOKEN_CAP
      // (50k) yet well under DIFF_LINE_CAP (5000). Without the guard the
      // word-LCS path would attempt a 60k×60k Uint32Array (~14 GB).
      const tokensPerLine = 60;
      const tokenRow = Array.from({ length: tokensPerLine }, (_, i) => `t${i}`).join(' ');
      const oldLines: string[] = [];
      const newLines: string[] = [];
      for (let i = 0; i < 1000; i++) {
        oldLines.push(`line${i} ${tokenRow}`);
        newLines.push(i === 500 ? `LINE${i} ${tokenRow}` : `line${i} ${tokenRow}`);
      }
      const r = await handleDiff({
        old: { markdown: oldLines.join('\n') },
        new: { markdown: newLines.join('\n') },
        output: 'hunks',
        granularity: 'word',
      });
      expect(r.ok).toBe(true);
      if (r.ok) {
        expect(r.data.truncated).toBe(true);
        expect(r.data.summary).toBeDefined();
      }
    });
  });
});
