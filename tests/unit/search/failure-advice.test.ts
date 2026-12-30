import { describe, it, expect } from 'vitest';
import { adviseSearch } from '../../../src/search/failure-advice.js';
import type { EngineTelemetry, SearchOutput } from '../../../src/types.js';

const row = (name: string, extra: Partial<EngineTelemetry>): EngineTelemetry =>
  ({ name, latency_ms: 1, result_count: 0, dedup_kept: 0, outcome: 'skipped', ...extra });
const failed = (extra: Partial<SearchOutput>): SearchOutput =>
  ({ status: 'failed', reason: 'some_engines_failed', results: [], query: 'q', engines_used: [], total_time_ms: 1, ...extra });

describe('adviseSearch', () => {
  it('names each blocked engine, how long it rests, and what to do instead', () => {
    const out = adviseSearch(failed({
      engine_telemetry: [
        row('duckduckgo', { reason: 'challenge', cooldown_remaining_ms: 420_000 }),
        row('wikipedia', { outcome: 'ok' }),
        row('mwmbl', { outcome: 'error', error: 'mwmbl returned 503' }),
      ],
      engine_warnings: [
        { engine: 'mwmbl', code: 'http_503', message: 'mwmbl returned 503' },
        { engine: 'searxng', code: 'error', message: 'google: access denied, brave: too many requests' },
      ],
    }), {});
    expect(out.next_step).toContain('duckduckgo is blocking us (about 7 min left)');
    expect(out.next_step).toContain('mwmbl: mwmbl returned 503');
    expect(out.next_step).toContain('searxng: google: access denied, brave: too many requests');
    expect(out.next_step).not.toContain('wikipedia');
    expect(out.next_step).toMatch(/does not mean that nothing exists/i);
    expect(out.next_step).toMatch(/fetch .*directly/i);
    expect(out.retry_after_seconds).toBe(420);
  });

  it('asks for a short wait when an engine was only held back by pacing', () => {
    const out = adviseSearch(failed({
      engine_telemetry: [row('duckduckgo', { reason: 'paced', cooldown_remaining_ms: 4_200 })],
    }), {});
    expect(out.next_step).toContain('duckduckgo was held back to stay under its limit');
    expect(out.retry_after_seconds).toBe(5);
  });

  it('tells the agent to reword when the answers were off topic', () => {
    const out = adviseSearch(failed({ reason: 'off_query' }), {});
    expect(out.next_step).toMatch(/more specific/i);
    expect(out.retry_after_seconds).toBeUndefined();
  });

  it('still names blocked engines when the few answers were off topic', () => {
    const out = adviseSearch(failed({
      reason: 'off_query',
      engine_telemetry: [row('duckduckgo', { reason: 'challenge', cooldown_remaining_ms: 600_000 })],
    }), {});
    expect(out.next_step).toContain('duckduckgo is blocking us (about 10 min left)');
    expect(out.next_step).not.toMatch(/more specific/i);
    expect(out.retry_after_seconds).toBe(600);
  });

  it('does not call an engine blocked when it answered off topic', () => {
    const out = adviseSearch(failed({
      engine_warnings: [{ engine: 'bing', code: 'off_query', message: 'off_query: 10 results share too little with the query' }],
    }), {});
    expect(out.next_step).not.toMatch(/blocked/);
    expect(out.next_step).toMatch(/more specific/i);
  });

  it('says nothing about a site when only the cache was asked', () => {
    const data = { ...failed({ ranking_path: 'cache' as const, notice: 'cache miss' }), status: 'empty' as const, reason: 'no_results' as const };
    expect(adviseSearch(data, { include_domains: ['a.com'] })).toBe(data);
  });

  it('names the other filters that may have emptied the set', () => {
    const data = { ...failed({}), status: 'empty' as const, reason: 'no_results' as const };
    expect(adviseSearch(data, { include_domains: ['a.com'], exact_match: true, from_date: '2026-01-01' }).warning)
      .toContain('No results from a.com with exact_match and the date range');
  });

  it('says which site had nothing, on an empty and on a failed search', () => {
    const empty = adviseSearch({ ...failed({}), status: 'empty', reason: 'no_results' }, { include_domains: ['a.com', 'b.org'] });
    expect(empty.warning).toContain('No results from a.com or b.org');
    expect(empty.next_step).toBeUndefined();
    expect(adviseSearch(failed({}), { include_domains: ['a.com'] }).next_step).toContain('a.com');
  });

  it('notes when results miss the path that was asked for', () => {
    const item = (url: string) => ({ title: 't', url, snippet: 's', relevance_score: 1 });
    const paths = ['github.com/openai/codex'];
    const miss = adviseSearch({ ...failed({ results: [item('https://github.com/other/repo')] }), status: 'ok', reason: undefined }, {}, paths);
    expect(miss.notice).toContain('github.com/openai/codex');
    const hit = adviseSearch({ ...failed({ results: [item('https://github.com/OpenAI/codex/issues/1')] }), status: 'ok', reason: undefined }, {}, paths);
    expect(hit.notice).toBeUndefined();
  });

  it('leaves a normal answer unchanged', () => {
    const data = { ...failed({ results: [{ title: 't', url: 'https://a.com', snippet: '', relevance_score: 1 }] }), status: 'ok' as const, reason: undefined };
    expect(adviseSearch(data, {})).toBe(data);
  });
});
