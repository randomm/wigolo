import { describe, it, expect, afterEach } from 'vitest';
import { expandQueryHeuristic } from '../../../src/search/multi-query.js';

const saved = process.env.WIGOLO_QUERY_EXPAND_VARIANTS;
afterEach(() => {
  if (saved === undefined) delete process.env.WIGOLO_QUERY_EXPAND_VARIANTS;
  else process.env.WIGOLO_QUERY_EXPAND_VARIANTS = saved;
});

describe('expandQueryHeuristic', () => {
  // Generated suffixes were most of the failed engine calls in production, and
  // the extra requests are what engines answer with a block.
  it('sends the query once by default', () => {
    delete process.env.WIGOLO_QUERY_EXPAND_VARIANTS;
    expect(expandQueryHeuristic('react server components')).toEqual(['react server components']);
  });
  it('still searches every part of a comparison by default', () => {
    delete process.env.WIGOLO_QUERY_EXPAND_VARIANTS;
    const out = expandQueryHeuristic('compare postgres, mysql and sqlite');
    expect(out).toHaveLength(4);
    expect(out[0]).toBe('compare postgres, mysql and sqlite');
    expect(out.join(' | ')).toContain('sqlite');
  });
  it('returns 3-5 unique variants with the original at index 0 when asked to', () => {
    process.env.WIGOLO_QUERY_EXPAND_VARIANTS = '5';
    const out = expandQueryHeuristic('react server components');
    expect(out.length).toBeGreaterThanOrEqual(3);
    expect(out.length).toBeLessThanOrEqual(5);
    expect(out[0]).toBe('react server components');
    expect(new Set(out).size).toBe(out.length);
  });
  it('trims leading/trailing whitespace on the original', () => {
    expect(expandQueryHeuristic('  go generics  ')[0]).toBe('go generics');
  });
});
