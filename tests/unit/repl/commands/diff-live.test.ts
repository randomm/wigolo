import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { CachedContent, FetchInput, StageResult, FetchOutput } from '../../../../src/types.js';
import type { ReplDeps } from '../../../../src/repl/commands/types.js';

vi.mock('../../../../src/cache/store.js', async (importOriginal) => ({
  normalizeUrl: (await importOriginal<typeof import('../../../../src/cache/store.js')>()).normalizeUrl,
  getCachedContent: vi.fn(),
  getCachedContentByHash: vi.fn(),
  isExpired: vi.fn(),
}));
vi.mock('../../../../src/tools/fetch.js', () => ({
  handleFetch: vi.fn(),
}));

import { getCachedContent, isExpired } from '../../../../src/cache/store.js';
import { handleFetch } from '../../../../src/tools/fetch.js';
import { executeDiff } from '../../../../src/repl/commands/diff.js';

const url = 'https://example.com/page';
const router = {} as ReplDeps['router'];
const deps: ReplDeps = { router, engines: [], backendStatus: {} as ReplDeps['backendStatus'] };

function cachedBody(): CachedContent {
  return {
    id: 1,
    url,
    normalizedUrl: url,
    title: 'Example',
    markdown: 'A',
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

function fetchResult(markdown: string, cached: boolean): StageResult<FetchOutput> {
  return {
    ok: true,
    data: {
      url,
      title: 'Example',
      markdown,
      metadata: {},
      links: [],
      images: [],
      cached,
    },
  };
}

describe('executeDiff live URL regression', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(getCachedContent).mockReturnValue(cachedBody());
    vi.mocked(isExpired).mockReturnValue(false);
    // Model handleFetch's cache behavior: without force_refresh it returns the
    // cached A; a forced live fetch returns B.
    vi.mocked(handleFetch).mockImplementation(async (input: FetchInput) => (
      input.force_refresh ? fetchResult('B', false) : fetchResult('A', true)
    ));
  });

  it('reports cached A versus live B as a change', async () => {
    const result = await executeDiff(
      { command: 'diff', positional: [url], flags: {} },
      deps,
    );

    expect(result.error).toBeUndefined();
    expect(result.changed).toBe(true);
    expect(result.unified_diff).toContain('-A');
    expect(result.unified_diff).toContain('+B');
    expect(handleFetch).toHaveBeenCalledWith(expect.objectContaining({ url, force_refresh: true }), router);
    expect(vi.mocked(getCachedContent).mock.invocationCallOrder[0]).toBeLessThan(
      vi.mocked(handleFetch).mock.invocationCallOrder[0],
    );
  });
});
