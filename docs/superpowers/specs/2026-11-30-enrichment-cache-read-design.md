# Enrichment cache reads — intent-keyed two-tier policy

Date: 2026-11-30 · Branch: `feature/enrichment-cache-read` · Size: small change
Decision record: `2026-11-30-enrichment-cache-approach` (owner picked Approach A)

## Intent and why

The two paths that gather page bodies — the search enrichment stage
(`src/search/content-fetch.ts`) and research's source gathering
(`src/research/pipeline.ts` `fetchSources`) — fetch live every time. They
write `url_cache` (`cacheContent`) but never read it, so a page fetched
minutes earlier (by `fetch`, a crawl, a prior research run with different
phrasing) is browser-rendered again. Under agent load this is pure waste:
browser renders are the expensive tier.

Owner framing: staleness depends on the subject matter — historical facts do
not age; fast-moving software pages can change in a week. A single fixed TTL
is wrong in both directions. Approach A keys the policy on the query's own
temporal shape, which wigolo already detects and ranking already trusts.

## Goals

- `doFetchAndExtract` and `fetchSources` serve eligible cached rows instead of
  re-fetching; browser/HTTP/TLS calls only happen on a real cache miss.
- Two tiers, keyed on `hasTemporalIntent(query)`:
  - **Temporal** query: serve only rows that are `isCacheUsable(...).usable`
    with `stale === false` AND age (`now - fetchedAt`) ≤
    `WIGOLO_ENRICH_TEMPORAL_MAX_AGE_MIN` (default 15 minutes).
  - **Evergreen** query: serve any row `isCacheUsable` calls usable,
    including stale-within-grace — grace is
    `WIGOLO_ENRICH_EVERGREEN_STALE_GRACE_HOURS` (default 24) beyond the row's
    `expiresAt` (itself stamped from `CACHE_TTL_CONTENT`, default 7 days).
- Honest surfacing: served content carries `content_cached: true`,
  `content_cached_at`, and `content_stale` (evergreen stale-served only), so an
  agent can see the evidence provenance. Never silently old.
- `force_refresh` (already threaded as `ctx.forceRefresh`; research: new
  opt-out) bypasses the lookup entirely.
- Rows labeled shell (`contentCompleteness.level === 'shell'`) are never
  served on either tier — always refetch (mirrors the fetch tool's rule).

## Non-goals

- No per-domain / per-page staleness classification (Approach C — ruled out:
  do not guess confidently about content we have not read).
- No revalidation (ETag/If-Modified-Since) and no change-detector coupling.
- No change to the fetch tool's cache gate or the query-keyed search-result
  cache (`getCachedSearchResults`) — both already work.
- No re-embedding on a cache serve (rows were embedded at write time).

## Anti-goals

- Serving a stale page to a temporal query unflagged — that is the
  confident-silent-wrongness failure this fork exists to remove.
- A false-positive `hasTemporalIntent` must never cost correctness: its worst
  case is an extra refetch (cost only).

## Constraints

- Reuse existing machinery only: `getCachedContent`, `isCacheUsable`,
  `hasTemporalIntent` (`src/search/core/recency-boost.ts`), the shell-label
  rule as implemented in `src/tools/fetch.ts`. No new staleness predicate.
- Cache lookup is synchronous SQLite on the enrichment hot path — it must not
  add per-URL latency beyond a prepared read, and must respect the existing
  `totalDeadline` checks in `fetchOne`.
- Config follows the `envInt(...)` + `settings`-key convention; the README /
  configuration doc env table is the single source for the two new knobs.
- Tests stay offline (unit; mocked store/router), per the constitution.
- Line budgets in AGENTS.md apply; enrichment files already carry large
  doc comments — keep additions tight.

## Approaches considered

- **A (chosen, owner):** intent-keyed two-tier as above. Uses the same
  temporal signal ranking already uses; failure modes asymmetric in the safe
  direction (wrong-temporal = cost, wrong-evergreen = flagged-stale).
- **B:** one fixed window for all queries. Simple but abandons the evergreen
  win entirely — most agent queries are evergreen, so B forfeits most of the
  savings.
- **C:** per-page/domain staleness classification. Invents an unverifiable
  classifier; ruled out by the bait-SERP lesson.

## Decided in conversation (owner)

- Approach A; defaults 15 min / 24 h grace are the builder's proposal below.
- No master kill-switch: `WIGOLO_ENRICH_TEMPORAL_MAX_AGE_MIN=0` disables the
  temporal tier's cache reads, and the search-side `force_refresh` covers
  one-off bypasses; a third knob would let operators disable only one tier by
  accident. (Builder's call, stated for the record.)

## Left to the builder

- New module name/location (suggest `src/search/enrich-cache.ts` exporting
  `lookupEnrichmentCache(url, { temporal }): { markdown, cachedAt, stale } | null`),
  exact wiring so both call sites share the helper.
- Where the temporal flag comes from at each call site: core-provider has
  `queries` in scope (pass `queries.some(hasTemporalIntent)` down through
  `FetchContentContext`); research's caller decides per merged batch (propose:
  `hasTemporalIntent` over the research question(s) at the dispatch seam).
- New optional fields on `SearchResultItem` (and `ResearchSource` if it has
  its own type) for the three flags.
- RED tests first (read before implementing): temporal-fresh serve,
  temporal-older refetch, evergreen-stale serve + flag, expired-row refetch,
  shell-row refetch, force_refresh bypass, truncation parity on served
  markdown (`maxContentChars` + total budget), no embed on serve.
