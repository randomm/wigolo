import { describe, expect, it, vi } from 'vitest';
import { onePaidRequest, paidStepReason } from '../../../../src/search/hybrid/paid-step.js';
import { markPartialIndexRow } from '../../../../src/search/partial-index.js';
import type {
  RawSearchResult,
  SearchEngine,
  SearchInput,
  SearchOutput,
  SearchResultItem,
} from '../../../../src/types.js';

function input(over: Partial<SearchInput> = {}): SearchInput {
  return { query: 'alpha beta gamma', ...over };
}

function row(title: string, url: string, snippet = ''): SearchResultItem {
  return { title, url, snippet, relevance_score: 0.5 };
}

function output(over: Partial<SearchOutput> = {}): SearchOutput {
  return {
    query: 'alpha beta gamma',
    results: [],
    engines_used: ['bing'],
    total_time_ms: 1,
    ...over,
  };
}

describe('paidStepReason', () => {
  it('never spends for cache mode', () => {
    expect(paidStepReason(input({ mode: 'cache' }), output())).toBeNull();
  });

  it('does not spend when the caller named other engines', () => {
    expect(paidStepReason(input({ search_engines: ['bing'] }), output())).toBeNull();
    expect(paidStepReason(input({ search_engines: [' BING ', 'duckduckgo'] }), output())).toBeNull();
  });

  it('always answers a caller who explicitly named kagi', () => {
    expect(paidStepReason(input({ search_engines: [' KAGI '] }), output({
      results: [row('alpha beta gamma', 'https://example.com/a')],
    }))).toBe('asked_for');
  });

  it('prioritises no results, partial-only rows, and a short domain filter', () => {
    expect(paidStepReason(input(), output())).toBe('no_results');
    const partial = row('alpha beta gamma', 'https://en.wikipedia.org/wiki/Alpha');
    markPartialIndexRow(partial);
    expect(paidStepReason(input(), output({ results: [partial] }))).toBe('partial_index_only');
    expect(paidStepReason(input({ include_domains: ['example.com'] }), output({
      results: [row('unrelated', 'https://example.com/a')],
    }))).toBe('domain_filter_short');
  });

  it('finds weak results only when a fallback signal fired', () => {
    const weak = output({
      fallback_signal: 'top1_high_score_low_overlap',
      results: [row('unrelated shopping page', 'https://shop.example/')],
    });
    expect(paidStepReason(input(), weak)).toBe('weak_results');
    expect(paidStepReason(input(), { ...weak, fallback_signal: null })).toBeNull();
    expect(paidStepReason(input({ max_results: 1 }), {
      ...weak,
      results: [row('alpha beta gamma', 'https://example.com/a')],
    })).toBeNull();
  });

  it('uses the best alignment over query arrays and ignores unasked partial rows', () => {
    const partial = row('alpha beta gamma', 'https://en.wikipedia.org/wiki/Alpha');
    markPartialIndexRow(partial);
    expect(paidStepReason(input({ query: ['alpha beta gamma', 'other words'] }), output({
      fallback_signal: 'partial_index_only',
      results: [partial],
    }))).toBe('partial_index_only');
    const weakWeb = row('unrelated', 'https://example.com/weak');
    expect(paidStepReason(input({ query: ['alpha beta gamma', 'other words'], max_results: 1 }), output({
      fallback_signal: 'top1_high_score_low_overlap',
      results: [partial, weakWeb],
    }))).toBe('weak_results');
    expect(paidStepReason(input({ query: ['alpha beta gamma', 'other words'], max_results: 1 }), output({
      fallback_signal: 'top1_high_score_low_overlap',
      results: [row('other words alpha beta gamma', 'https://example.com/a')],
    }))).toBeNull();
  });
});

describe('onePaidRequest', () => {
  it('sends one request for several variants with the original query and first options', async () => {
    const raw: RawSearchResult = {
      title: 'Answer', url: 'https://example.com/a', snippet: 'alpha', relevance_score: 1, engine: 'kagi',
    };
    const engine: SearchEngine = { name: 'kagi', search: vi.fn(async () => [raw]) };
    const adapter = onePaidRequest(engine, 'caller original query');
    const firstOptions = { originalQuery: 'variant one', maxResults: 7 };
    const [first, second] = await Promise.all([
      adapter.search('variant one', firstOptions),
      adapter.search('variant two', { maxResults: 99 }),
    ]);

    expect(engine.search).toHaveBeenCalledTimes(1);
    expect(engine.search).toHaveBeenCalledWith('caller original query', firstOptions);
    expect(first).toEqual([raw]);
    expect(second).toEqual([]);
  });
});
