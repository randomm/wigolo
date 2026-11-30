import { describe, it, expect } from 'vitest';
import type { SearchInput, SearchResultItem } from '../../../src/types.js';
import { capMergedPageReads } from '../../../src/search/page-read.js';

// WHY (upstream v0.3.6 sync, Review Focus): the fork's enrichment cache stamps
// cache provenance (content_cached / content_cached_at / content_stale) on a
// row alongside its markdown body. When the merge cap drops a row's page text,
// the provenance flags must go with it — a bodyless row still claiming
// "this content was served from cache, fetched at T" is exactly the kind of
// lie capMergedPageReads exists to prevent. Upstream's destructure (written
// before these flags existed) does not know about them.

function readRow(url: string): SearchResultItem {
  return {
    title: 't',
    url,
    snippet: 's',
    relevance_score: 1,
    markdown_content: `# body of ${url}`,
    content_cached: true,
    content_cached_at: '2026-11-30T10:00:00.000Z',
    content_stale: true,
  };
}

describe('capMergedPageReads — enrichment provenance flags follow the body', () => {
  const input: SearchInput = { query: 'q', read: 1 };

  it('keeps body and flags on a kept row', () => {
    const out = capMergedPageReads(input, [readRow('https://a/1'), readRow('https://a/2')]);
    expect(out[0].markdown_content).toBe('# body of https://a/1');
    expect(out[0].content_cached).toBe(true);
    expect(out[0].content_cached_at).toBe('2026-11-30T10:00:00.000Z');
    expect(out[0].content_stale).toBe(true);
  });

  it('dropped rows lose content_cached/content_cached_at/content_stale with the body', () => {
    const out = capMergedPageReads(input, [readRow('https://a/1'), readRow('https://a/2')]);
    expect(out[1].markdown_content).toBeUndefined();
    expect(out[1].content_cached).toBeUndefined();
    expect(out[1].content_cached_at).toBeUndefined();
    expect(out[1].content_stale).toBeUndefined();
  });
});
