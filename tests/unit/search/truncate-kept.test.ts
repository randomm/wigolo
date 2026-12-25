import { describe, it, expect } from 'vitest';
import { truncateSmartlyKept, surrogateSafeEnd, TRUNC_MARKER } from '../../../src/search/truncate.js';
import { tokenCutPoint, MARKER_TOKEN_BUDGET } from '../../../src/search/tokens.js';

describe('truncateSmartlyKept (fork: content windows)', () => {
  it('reports the source length kept, not the marker', () => {
    const text = 'alpha\n\nbeta\n\n' + 'gamma '.repeat(40);
    const r = truncateSmartlyKept(text, 30);
    expect(r.truncated).toBe(true);
    expect(r.text).toBe(text.slice(0, r.kept) + TRUNC_MARKER);
  });

  it('reports untruncated text in full', () => {
    expect(truncateSmartlyKept('short', 100)).toEqual({ text: 'short', kept: 5, truncated: false });
  });

  it('never splits a surrogate pair', () => {
    const text = 'a'.repeat(9) + '😀' + 'b'.repeat(5);
    const r = truncateSmartlyKept(text, 10);
    expect(r.kept).toBe(9);
    expect(surrogateSafeEnd(text, 10)).toBe(9);
  });
});

describe('tokenCutPoint (fork: content windows)', () => {
  it('returns null when the text fits', () => {
    expect(tokenCutPoint('hello world', 100)).toBeNull();
  });

  it('keeps a true prefix and never ends on a split code point', () => {
    const text = Array.from({ length: 40 }, (_, i) => `Line ${i} 😀🎉 café naïve.`).join('\n');
    for (let budget = MARKER_TOKEN_BUDGET + 1; budget < 60; budget++) {
      const cut = tokenCutPoint(text, budget);
      if (cut === null) continue;
      const kept = text.slice(0, cut);
      expect(text.startsWith(kept)).toBe(true);
      expect(kept.includes('\uFFFD')).toBe(false);
      const last = kept.charCodeAt(kept.length - 1);
      expect(last >= 0xd800 && last <= 0xdbff).toBe(false);
    }
  });
});
