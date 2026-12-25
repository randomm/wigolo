import { describe, it, expect, vi, beforeEach } from 'vitest';
import { createHash } from 'node:crypto';
import type { FetchInput, FetchOutput, CachedContent, ExtractionResult } from '../../../src/types.js';
import type { SmartRouter } from '../../../src/fetch/router.js';

vi.mock('../../../src/cache/store.js', () => ({
  getCachedContent: vi.fn(),
  cacheContent: vi.fn(),
  isCacheUsable: vi.fn(),
}));

const extractMock = vi.fn();
vi.mock('../../../src/providers/extract-provider.js', () => ({
  getExtractProvider: vi.fn(async () => ({
    name: 'v1' as const,
    extract: extractMock,
  })),
  _resetExtractProviderForTest: vi.fn(),
}));

vi.mock('../../../src/logger.js', () => ({
  createLogger: () => ({
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
  }),
}));

vi.mock('../../../src/cache/change-detector.js', () => ({
  detectChange: vi.fn(),
}));

import { handleFetch } from '../../../src/tools/fetch.js';
import { getCachedContent, isCacheUsable } from '../../../src/cache/store.js';
import { countTokens } from '../../../src/search/tokens.js';
import { extractSection } from '../../../src/extraction/markdown.js';

const MARKER = '\n\n[... content truncated]';
const URL_ = 'https://example.com/long';

function sha256(s: string): string {
  return createHash('sha256').update(s).digest('hex');
}

// A long multi-paragraph page: headings, emoji (surrogate pairs), links, a
// fenced code block and a literal truncation marker inside the body.
function buildDoc(): string {
  const parts: string[] = ['# Long Report 📊'];
  for (let i = 0; i < 40; i++) {
    parts.push(`## Section ${i} 🚀 ${'word '.repeat(10 + (i % 7))}`.trimEnd());
    parts.push(
      `Paragraph ${i} with emoji 😀🎉 and a [link ${i}](https://example.com/p/${i}) plus ${'text '.repeat(20 + i)}.`,
    );
    if (i === 5) parts.push('Literal marker in body: [... content truncated]');
    if (i === 7) parts.push('```js\n# not a heading\nconst x = 1;\n```');
    parts.push('- item one\n- item two 🙂');
  }
  return parts.join('\n\n');
}

const DOC = buildDoc();

function makeExtraction(markdown: string, overrides: Partial<ExtractionResult> = {}): ExtractionResult {
  return {
    title: 'Long',
    markdown,
    metadata: {},
    links: [],
    images: [],
    extractor: 'defuddle',
    ...overrides,
  };
}

function mockRouter() {
  return {
    fetch: vi.fn().mockResolvedValue({
      url: URL_,
      finalUrl: URL_,
      html: '<html><body>x</body></html>',
      contentType: 'text/html',
      statusCode: 200,
      method: 'http',
      headers: {},
    }),
    getDomainStats: vi.fn(),
  } as unknown as SmartRouter;
}

function makeCached(markdown: string, overrides: Partial<CachedContent> = {}): CachedContent {
  return {
    id: 1,
    url: URL_,
    normalizedUrl: URL_,
    title: 'Long',
    markdown,
    rawHtml: '<html></html>',
    metadata: '{}',
    links: '[]',
    images: '[]',
    fetchMethod: 'http',
    extractorUsed: 'defuddle',
    contentHash: sha256(markdown),
    fetchedAt: new Date().toISOString(),
    expiresAt: new Date(Date.now() + 3600000).toISOString(),
    ...overrides,
  };
}

type Path = 'fresh' | 'cached';

function runner(path: Path, source: string) {
  const router = mockRouter();
  if (path === 'fresh') {
    extractMock.mockResolvedValue(makeExtraction(source));
    vi.mocked(getCachedContent).mockReturnValue(null);
  } else {
    vi.mocked(getCachedContent).mockReturnValue(makeCached(source));
  }
  return (input: FetchInput) => handleFetch(input, router);
}

async function fetchOk(run: (i: FetchInput) => ReturnType<typeof handleFetch>, input: FetchInput): Promise<FetchOutput> {
  const r = await run(input);
  if (!r.ok) throw new Error(`expected ok, got ${r.error}: ${r.error_reason}`);
  return r.data;
}

describe('handleFetch content windows (fork: start_index)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(isCacheUsable).mockReturnValue({ usable: true, stale: false });
  });

  // Property: walk the whole page window by window. Each window must be the
  // exact source slice (plus the marker only when clipped), each next offset
  // must advance, and the windows must reassemble the full markdown.
  const budgets: Array<[string, Partial<FetchInput>]> = [
    ['max_chars', { max_chars: 400 }],
    ['max_content_chars', { max_content_chars: 700 }],
    ['max_tokens_out', { max_tokens_out: 60 }],
    ['max_content_chars + max_tokens_out', { max_content_chars: 900, max_tokens_out: 80 }],
  ];

  for (const path of ['fresh', 'cached'] as Path[]) {
    for (const [label, budget] of budgets) {
      it(`reassembles exactly on the ${path} path with ${label}`, async () => {
        const run = runner(path, DOC);
        const pieces: string[] = [];
        let start = 0;
        let steps = 0;
        for (;;) {
          steps++;
          expect(steps).toBeLessThan(DOC.length + 2);
          const out = await fetchOk(run, { url: URL_, start_index: start, ...budget });
          expect(out.total_chars).toBe(DOC.length);
          expect(out.content_hash).toBe(sha256(DOC));
          if (out.next_start_index === undefined) {
            // Final window: nothing clipped, so the text is exactly the rest.
            expect(out.markdown).toBe(DOC.slice(start));
            pieces.push(DOC.slice(start));
            break;
          }
          const next = out.next_start_index;
          expect(next).toBeGreaterThan(start);
          expect(next).toBeLessThanOrEqual(DOC.length);
          const body = DOC.slice(start, next);
          expect(out.markdown === body || out.markdown === body + MARKER).toBe(true);
          if (budget.max_tokens_out !== undefined) {
            expect(countTokens(out.markdown)).toBeLessThanOrEqual(budget.max_tokens_out);
          }
          pieces.push(body);
          start = next;
        }
        expect(steps).toBeGreaterThan(1);
        expect(pieces.join('')).toBe(DOC);
      });
    }
  }

  it('starts from the given offset before max_chars applies', async () => {
    const run = runner('cached', DOC);
    const out = await fetchOk(run, { url: URL_, start_index: 100, max_chars: 50 });
    expect(out.markdown).toBe(DOC.slice(100, 150));
    expect(out.next_start_index).toBe(150);
  });

  it('keeps the default response unchanged when no window is requested or clipped', async () => {
    const run = runner('fresh', '# Short\n\nTiny page.');
    const out = await fetchOk(run, { url: URL_ });
    expect('total_chars' in out).toBe(false);
    expect('next_start_index' in out).toBe(false);
    expect(out.markdown).toBe('# Short\n\nTiny page.');
  });

  it('returns an empty ok window past the end, with total_chars and no next', async () => {
    for (const path of ['fresh', 'cached'] as Path[]) {
      const run = runner(path, DOC);
      const out = await fetchOk(run, { url: URL_, start_index: DOC.length + 10 });
      expect(out.markdown).toBe('');
      expect(out.total_chars).toBe(DOC.length);
      expect('next_start_index' in out).toBe(false);
    }
  });

  it('never returns next_start_index equal to start_index, even for a zero budget', async () => {
    const run = runner('cached', DOC);
    const out = await fetchOk(run, { url: URL_, start_index: 20, max_chars: 0 });
    expect(out.next_start_index).toBeGreaterThan(20);
    expect(DOC.slice(20, out.next_start_index)).toMatch(/^./u);
  });

  it('does not split a surrogate pair at a window edge', async () => {
    const source = 'a'.repeat(9) + '😀' + 'b'.repeat(5);
    const run = runner('cached', source);
    const first = await fetchOk(run, { url: URL_, start_index: 0, max_chars: 10 });
    expect(first.next_start_index).toBe(9);
    expect(first.markdown).toBe('a'.repeat(9));
    const second = await fetchOk(run, { url: URL_, start_index: 9, max_chars: 3 });
    expect(second.markdown).toBe('😀' + 'b');
    expect(second.next_start_index).toBe(12);
  });

  it('windows the selected section and reports the section length as total_chars', async () => {
    const page = '# Top\n\nIntro text.\n\n## Target\n\n' + 'Body line. '.repeat(30) + '\n\n## Other\n\nNope.';
    const section = extractSection(page, 'Target').content;
    const run = runner('cached', page);
    const out = await fetchOk(run, { url: URL_, section: 'Target', start_index: 5, max_chars: 40 });
    expect(out.total_chars).toBe(section.length);
    expect(out.markdown).toBe(section.slice(5, 45));
    expect(out.next_start_index).toBe(45);
  });

  it('computes content_hash on the cached path for a legacy row with no stored hash', async () => {
    vi.mocked(getCachedContent).mockReturnValue(makeCached(DOC, { contentHash: '' }));
    const out = await fetchOk(runner('cached', DOC), { url: URL_, start_index: 0, max_chars: 100 });
    expect(out.content_hash).toBe(sha256(DOC));
  });

  it('rejects a start_index that is not a non-negative integer with invalid_input', async () => {
    const router = mockRouter();
    for (const bad of [-1, 1.5, Number.NaN, '3', null]) {
      const r = await handleFetch({ url: URL_, start_index: bad as unknown as number }, router);
      expect(r.ok).toBe(false);
      if (r.ok) continue;
      expect(r.error).toBe('invalid_input');
    }
  });
});

describe('handleFetch include_link_text (fork)', () => {
  const page = [
    '# Intro',
    'See [Alpha   docs](https://a.example/one) and [Alpha docs](https://a.example/one) again.',
    '[![Logo alt](https://a.example/logo.png)](https://b.example/home)',
    '## Code',
    '```js',
    '# not a heading',
    '[in code](https://c.example/code)',
    '```',
    'Then [After code](https://d.example/after "Title").',
  ].join('\n');

  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(isCacheUsable).mockReturnValue({ usable: true, stale: false });
  });

  it('adds link_details on the fresh path, matching links order', async () => {
    const extracted = makeExtraction(page, {
      links: ['https://a.example/one', 'https://b.example/home', 'https://c.example/code', 'https://d.example/after'],
    });
    extractMock.mockResolvedValue(extracted);
    vi.mocked(getCachedContent).mockReturnValue(null);
    const out = await fetchOk((i) => handleFetch(i, mockRouter()), { url: URL_, include_link_text: true });
    expect(out.links).toEqual(['https://a.example/one', 'https://b.example/home', 'https://c.example/code', 'https://d.example/after']);
    expect(out.link_details).toEqual([
      { url: 'https://a.example/one', text: 'Alpha docs', section: 'Intro' },
      { url: 'https://b.example/home', text: 'Logo alt', section: 'Intro' },
      { url: 'https://c.example/code', text: 'in code', section: 'Code' },
      { url: 'https://d.example/after', text: 'After code', section: 'Code' },
    ]);
  });

  it('adds the same link_details on the cached path, from the section when given', async () => {
    vi.mocked(getCachedContent).mockReturnValue(makeCached(page));
    const out = await fetchOk((i) => handleFetch(i, mockRouter()), { url: URL_, section: 'Intro', include_link_text: true });
    expect(out.links).toEqual(['https://a.example/one', 'https://b.example/home']);
    expect(out.link_details).toEqual([
      { url: 'https://a.example/one', text: 'Alpha docs', section: 'Intro' },
      { url: 'https://b.example/home', text: 'Logo alt', section: 'Intro' },
    ]);
  });

  it('limits link_details to the returned links when the extractor reports a different set', async () => {
    extractMock.mockResolvedValue(makeExtraction(page, { links: ['https://a.example/one', 'https://only-extractor.example/'] }));
    vi.mocked(getCachedContent).mockReturnValue(null);
    const out = await fetchOk((i) => handleFetch(i, mockRouter()), { url: URL_, include_link_text: true });
    expect(out.link_details?.map(d => d.url)).toEqual(out.links);
    expect(out.link_details?.[0]).toEqual({ url: 'https://a.example/one', text: 'Alpha docs', section: 'Intro' });
  });

  it('leaves link_details out unless requested', async () => {
    vi.mocked(getCachedContent).mockReturnValue(makeCached(page));
    const out = await fetchOk(() => handleFetch({ url: URL_ }, mockRouter()), { url: URL_ });
    expect('link_details' in out).toBe(false);
    expect(out.links.every(l => typeof l === 'string')).toBe(true);
  });
});

describe('FETCH_TOOL_SCHEMA (fork: content windows and link text)', () => {
  it('declares start_index as a non-negative integer and include_link_text as a boolean', async () => {
    const { FETCH_TOOL_SCHEMA } = await import('../../../src/server/tool-schemas.js');
    const props = FETCH_TOOL_SCHEMA.properties as Record<string, { type?: string; minimum?: number }>;
    expect(props.start_index).toMatchObject({ type: 'integer', minimum: 0 });
    expect(props.include_link_text).toMatchObject({ type: 'boolean' });
  });
});
