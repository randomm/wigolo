import { getCachedContent, isCacheUsable, parseUtcTimestamp } from '../cache/store.js';
import { getConfig } from '../config.js';
import { createLogger } from '../logger.js';
import type { CachedContent } from '../types.js';

const log = createLogger('search');

/** A cache row the caller may serve as enrichment content. */
export interface EnrichCacheHit {
  markdown: string;
  /** The row's stored extraction title, absent when blank — research uses it
   * for fresh-path parity (`extraction.title || result.title` semantics). */
  title?: string;
  /** `fetchedAt` of the served row (ISO UTC) — surfaced as content_cached_at. */
  cachedAt: string;
  /** True when an evergreen serve was already past `expiresAt` (grace window). */
  stale: boolean;
  /** The row's completeness label, surfaced by research as content_completeness
   * so a cache-served source participates in shell-completeness accounting
   * instead of silently bypassing it (upstream v0.3.6 port requirement). */
  contentCompleteness?: CachedContent['contentCompleteness'];
  /** The row's stored raw HTML, absent when blank. The agent tool needs it for
   * schema extraction; research ignores it. */
  rawHtml?: string;
}

/**
 * Intent-keyed two-tier cache lookup shared by the search enrichment stage
 * (`content-fetch.ts`) and research source gathering (`research/pipeline.ts`).
 * Both wrote `url_cache` but never read it, so repeat candidates were
 * re-fetched/re-rendered on every run.
 *
 * Tiers, chosen by the CALLER from `hasTemporalIntent` of the query set:
 *  - temporal: only a row that is usable-and-not-stale AND younger than
 *    `enrichTemporalMaxAgeMin` may serve. 0 disables the tier (always miss).
 *  - evergreen: any row `isCacheUsable` accepts, including expired-within-
 *    `enrichEvergreenStaleGraceHours` — served with `stale: true` so the
 *    caller can flag provenance. Never silently old.
 *
 * Never served, on either tier: missing row, blank markdown (same class as
 * the #27 empty-document fix), and `shell`-labelled captures (mirrors the
 * fetch tool's gate). A temporal row with an unparseable `fetchedAt` misses —
 * never trust an undated row where freshness is the point; evergreen still
 * serves it (`isCacheUsable` does not read `fetchedAt`).
 *
 * Synchronous SQLite read on the enrichment hot path: one prepared lookup per
 * URL via the existing store accessor, no router, no embedding. A store
 * failure (e.g. the DB handle is not ready) fails open to a miss — the cache
 * read is an optimization and must never kill the live path or surface as a
 * fetch error.
 */
export function lookupEnrichmentCache(
  url: string,
  opts: { temporal?: boolean }, // undefined = evergreen tier
): EnrichCacheHit | null {
  try {
    const row = getCachedContent(url);
    if (!row) return null;
    if (!row.markdown || row.markdown.trim().length === 0) return null;
    if (row.contentCompleteness?.level === 'shell') return null;
    // research/pipeline.ts still writes without the router's stage-error guard,
    // so a block/error page can land in url_cache from that path — never serve
    // an error-status row as content (audit hardening, 2026-12-07 sync).
    if (typeof row.httpStatus === 'number' && row.httpStatus >= 400) return null;
    // Rows written under an extraction budget (the enrichment writers clip to
    // the caller's content_max_chars) must never replay as a complete page.
    try {
      const meta = JSON.parse(row.metadata || '{}') as Record<string, unknown>;
      if (meta?.enrichTruncated === true) return null;
    } catch {
      // Unparseable metadata is not evidence of truncation — do not block.
    }

    const config = getConfig();

    if (opts.temporal) {
      const maxAgeMin = config.enrichTemporalMaxAgeMin;
      if (maxAgeMin <= 0) return null;
      const usable = isCacheUsable(row, { staleMaxSeconds: 0 });
      if (!usable.usable || usable.stale) return null;
      // Store rows carry zone-less "YYYY-MM-DD HH:MM:SS" UTC — the store's
      // parseUtcTimestamp re-attaches the marker bare Date.parse would read
      // as local time (shifting age by the host UTC offset).
      const fetchedMs = parseUtcTimestamp(row.fetchedAt);
      if (Number.isNaN(fetchedMs)) return null;
      if (Date.now() - fetchedMs > maxAgeMin * 60_000) return null;
      return {
        markdown: row.markdown,
        title: row.title || undefined,
        cachedAt: row.fetchedAt,
        stale: false,
        contentCompleteness: row.contentCompleteness,
        rawHtml: row.rawHtml || undefined,
      };
    }

    const usable = isCacheUsable(row, {
      staleMaxSeconds: config.enrichEvergreenStaleGraceHours * 3600,
    });
    if (!usable.usable) return null;
    if (usable.stale) {
      log.debug('enrichment cache: serving stale-within-grace row', {
        url,
        fetchedAt: row.fetchedAt,
      });
    }
    return {
      markdown: row.markdown,
      title: row.title || undefined,
      cachedAt: row.fetchedAt,
      stale: usable.stale,
      contentCompleteness: row.contentCompleteness,
      rawHtml: row.rawHtml || undefined,
    };
  } catch (err) {
    log.debug('enrichment cache lookup failed — falling through to live fetch', {
      url,
      error: err instanceof Error ? err.message : String(err),
    });
    return null;
  }
}
