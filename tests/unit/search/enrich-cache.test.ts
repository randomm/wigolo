import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

// ── Mocks ─────────────────────────────────────────────────────────────────
// store: getCachedContent is per-test; isCacheUsable mirrors the REAL
// contract in src/cache/store.ts:307 (no expiresAt → usable-not-stale;
// expired within staleMaxSeconds → usable-stale; beyond → unusable).
const getCachedMock = vi.fn();
vi.mock('../../../src/cache/store.js', () => ({
  getCachedContent: (url: string) => getCachedMock(url),
  parseUtcTimestamp: (value: string) => {
    const normalized = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(value)
      ? `${value.replace(' ', 'T')}Z`
      : value;
    return new Date(normalized).getTime();
  },
  isCacheUsable: (
    row: { expiresAt: string | null },
    opts: { staleMaxSeconds?: number },
  ) => {
    if (!row.expiresAt) return { usable: true, stale: false };
    const exp = Date.parse(row.expiresAt);
    const now = Date.now();
    if (exp >= now) return { usable: true, stale: false };
    const graceMs = (opts.staleMaxSeconds ?? 0) * 1000;
    if (now - exp <= graceMs) return { usable: true, stale: true };
    return { usable: false, stale: false };
  },
}));

const configRef = {
  enrichTemporalMaxAgeMin: 15,
  enrichEvergreenStaleGraceHours: 24,
};
vi.mock('../../../src/config.js', () => ({
  getConfig: () => ({ ...configRef }),
}));

vi.mock('../../../src/logger.js', () => ({
  createLogger: () => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }),
}));

import { lookupEnrichmentCache } from '../../../src/search/enrich-cache.js';

const MIN = 60_000;
const iso = (msAgo: number) => new Date(Date.now() - msAgo).toISOString();

function row(over: Record<string, unknown> = {}) {
  return {
    url: 'https://example.com/page',
    normalizedUrl: 'https://example.com/page',
    markdown: 'real body content',
    fetchedAt: iso(60_000),           // 1 minute old
    expiresAt: iso(-24 * 3600_000),   // expires in 24h
    contentCompleteness: undefined,
    ...over,
  };
}

describe('lookupEnrichmentCache', () => {
  beforeEach(() => {
    getCachedMock.mockReset();
    configRef.enrichTemporalMaxAgeMin = 15;
    configRef.enrichEvergreenStaleGraceHours = 24;
  });

  it('evergreen: serves a fresh usable row, not stale', () => {
    getCachedMock.mockReturnValue(row());
    expect(lookupEnrichmentCache('https://example.com/page', { temporal: false }))
      .toEqual({ markdown: 'real body content', cachedAt: expect.any(String), stale: false });
  });

  it('evergreen: serves expired-within-grace with stale=true', () => {
    getCachedMock.mockReturnValue(row({ expiresAt: iso(3600_000) })); // expired 1h ago, grace 24h
    const hit = lookupEnrichmentCache('https://example.com/page', { temporal: false });
    expect(hit).not.toBeNull();
    expect(hit!.stale).toBe(true);
  });

  it('evergreen: refuses expired beyond grace', () => {
    getCachedMock.mockReturnValue(row({ expiresAt: iso(30 * 24 * 3600_000) }));
    expect(lookupEnrichmentCache('https://example.com/page', { temporal: false })).toBeNull();
  });

  it('temporal: serves row within the fresh window', () => {
    getCachedMock.mockReturnValue(row({ fetchedAt: iso(14 * MIN) }));
    const hit = lookupEnrichmentCache('https://example.com/page', { temporal: true });
    expect(hit).not.toBeNull();
    expect(hit!.stale).toBe(false);
  });

  it('temporal: refuses row older than the fresh window even if not expired', () => {
    getCachedMock.mockReturnValue(row({ fetchedAt: iso(16 * MIN) }));
    expect(lookupEnrichmentCache('https://example.com/page', { temporal: true })).toBeNull();
  });

  it('temporal: maxAgeMin=0 disables the tier entirely', () => {
    configRef.enrichTemporalMaxAgeMin = 0;
    getCachedMock.mockReturnValue(row({ fetchedAt: iso(1000) })); // 1 second old
    expect(lookupEnrichmentCache('https://example.com/page', { temporal: true })).toBeNull();
  });

  it('temporal: refuses stale (expired) rows regardless of age window', () => {
    // expired 1 min ago but fetchedAt 1 min ago — the age window alone must
    // not smuggle an expired row into the temporal tier.
    getCachedMock.mockReturnValue(row({ fetchedAt: iso(MIN), expiresAt: iso(MIN) }));
    expect(lookupEnrichmentCache('https://example.com/page', { temporal: true })).toBeNull();
  });

  it('shell-labelled rows are never served on either tier', () => {
    getCachedMock.mockReturnValue(row({ contentCompleteness: { level: 'shell' } }));
    expect(lookupEnrichmentCache('https://example.com/page', { temporal: false })).toBeNull();
    expect(lookupEnrichmentCache('https://example.com/page', { temporal: true })).toBeNull();
  });

  it('blank or whitespace markdown is never served', () => {
    getCachedMock.mockReturnValue(row({ markdown: '   ' }));
    expect(lookupEnrichmentCache('https://example.com/page', { temporal: false })).toBeNull();
  });

  it('store failure fails open to a miss (never kills the live path)', () => {
    getCachedMock.mockImplementation(() => {
      throw new Error('SQLITE misconfigured');
    });
    expect(lookupEnrichmentCache('https://example.com/page', { temporal: false })).toBeNull();
    expect(lookupEnrichmentCache('https://example.com/page', { temporal: true })).toBeNull();
  });

  it('missing row is a miss', () => {
    getCachedMock.mockReturnValue(null);
    expect(lookupEnrichmentCache('https://example.com/page', { temporal: false })).toBeNull();
  });

  it('legacy row without expiresAt: evergreen serves it; temporal gates on age', () => {
    getCachedMock.mockReturnValue(row({ expiresAt: null, fetchedAt: iso(3 * 24 * 3600_000) }));
    expect(lookupEnrichmentCache('https://example.com/page', { temporal: false })).not.toBeNull();
    expect(lookupEnrichmentCache('https://example.com/page', { temporal: true })).toBeNull();
    getCachedMock.mockReturnValue(row({ expiresAt: null, fetchedAt: iso(5 * MIN) }));
    expect(lookupEnrichmentCache('https://example.com/page', { temporal: true })).not.toBeNull();
  });

  it('unparseable fetchedAt: temporal misses, evergreen still serves', () => {
    getCachedMock.mockReturnValue(row({ fetchedAt: 'not-a-date' }));
    expect(lookupEnrichmentCache('https://example.com/page', { temporal: true })).toBeNull();
    expect(lookupEnrichmentCache('https://example.com/page', { temporal: false })).not.toBeNull();
  });

  // Real store rows carry `fetched_at` from `toIsoSeconds` as zone-less
  // "YYYY-MM-DD HH:MM:SS" UTC (src/cache/store.ts). Bare Date.parse reads that
  // as LOCAL time and shifts every age by the host UTC offset — the store's
  // parseUtcTimestamp exists for exactly this. Pinned TZs so these fail on
  // any host with the naive parse: +02:00 exposes age-inflation (a fresh row
  // reads ancient → temporal tier silently dead), -05:00 exposes
  // age-negative (stale rows served as fresh-unflagged — the spec anti-goal).
  const withTz = (tz: string, fn: () => void) => {
    const prev = process.env.TZ;
    process.env.TZ = tz;
    try {
      fn();
    } finally {
      process.env.TZ = prev;
    }
  };
  const zoneless = (msAgo: number) =>
    new Date(Date.now() - msAgo).toISOString().replace('T', ' ').slice(0, 19);

  it('temporal: zone-less fresh row is fresh on a UTC+2 host', () => {
    withTz('Europe/Helsinki', () => {
      getCachedMock.mockReturnValue(row({ fetchedAt: zoneless(2 * MIN) }));
      const hit = lookupEnrichmentCache('https://example.com/page', { temporal: true });
      expect(hit).not.toBeNull();
      expect(hit!.stale).toBe(false);
    });
  });

  it('temporal: zone-less 30-min-old row misses on a UTC-5 host (no negative age)', () => {
    withTz('America/New_York', () => {
      getCachedMock.mockReturnValue(row({ fetchedAt: zoneless(30 * MIN) }));
      expect(lookupEnrichmentCache('https://example.com/page', { temporal: true })).toBeNull();
    });
  });

  it('rows written under an extraction budget (enrichTruncated) are never served', () => {
    getCachedMock.mockReturnValue(row({ metadata: JSON.stringify({ enrichTruncated: true }) }));
    expect(lookupEnrichmentCache('https://example.com/page', { temporal: false })).toBeNull();
    expect(lookupEnrichmentCache('https://example.com/page', { temporal: true })).toBeNull();
  });

  it('unparseable row metadata does not block serving', () => {
    getCachedMock.mockReturnValue(row({ metadata: '{not json' }));
    expect(lookupEnrichmentCache('https://example.com/page', { temporal: false })).not.toBeNull();
  });
});
