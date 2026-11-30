# Enrichment Cache Reads Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Search enrichment (`content-fetch.ts`) and research source gathering (`research/pipeline.ts fetchSources`) serve eligible `url_cache` rows instead of re-fetching, under an intent-keyed two-tier policy.

**Architecture:** One shared synchronous helper (`src/search/enrich-cache.ts`) consults `getCachedContent` + `isCacheUsable` before any router call; the tier choice comes from `hasTemporalIntent` at each call site. Fresh-window-only for temporal queries; usable-with-grace and stale-flagged for evergreen. Shell-labelled rows and blank markdown never serve; `force_refresh` bypasses.

**Tech Stack:** TypeScript, vitest, better-sqlite3-backed store (mocked in unit tests).

**Spec:** `docs/superpowers/specs/2026-11-30-enrichment-cache-read-design.md`

## Global Constraints

- Tests are offline unit tests with the store/router mocked — never a live endpoint; follow the existing mock pattern in `tests/unit/search/content-fetch.test.ts`.
- Conventional Commits; every commit ends with `Co-Authored-By: Claude Code <noreply@anthropic.com>`; branch `feature/enrichment-cache-read`; never push main, squash-merge only.
- Env knobs follow the `envInt('NAME', default, settings, 'camelKey')` convention in `src/config.ts` (see `fastStaleMaxHours` at :847 for the `WIGOLO_`-prefixed style); the env table in `docs/configuration.md` is the single source — no restatement elsewhere.
- Reuse only existing machinery: `getCachedContent`, `isCacheUsable` (`src/cache/store.ts`), `hasTemporalIntent` (`src/search/core/recency-boost.ts:63`), the shell rule (`contentCompleteness?.level === 'shell'`) as used in `src/tools/fetch.ts:236`. No new staleness predicate.
- A cache serve must never call the router, must never call `embedAsync`, and must apply the same truncation as a fresh fetch.

## Review Focus

- Row with `expiresAt === null` (legacy rows): `isCacheUsable` reports usable-not-stale — evergreen serves it; temporal still gates on `fetchedAt` age. → Task 2 test.
- Row with unparseable/missing `fetchedAt`: treat as a cache miss (never trust an undated row on the temporal tier; evergreen still serves it as usable, which is `isCacheUsable`'s contract). → Task 2 test.
- Row whose `markdown` is empty/whitespace: never serve — return miss (same class of bug as #27's empty documents). → Task 2 test.
- Cached markdown longer than `ctx.maxContentChars`: served content passes the exact same `truncateSmartly` path as fresh content, and the caller-level `maxTotalChars` budget loop is untouched. → Task 3 test.
- Research with `force_refresh: true`: zero cache reads, all sources live. → Task 4 test.

---

### Task 1: Config knobs + result fields

**Files:**
- Modify: `src/config.ts` (interface ~line 80 area next to `fastStaleMaxHours`; loader next to :847)
- Modify: `src/types.ts` (`SearchResultItem` ~:571-591, `ResearchSource` :788-798, `ResearchInput` :775)
- Test: `tests/unit/config.test.ts` (extend existing suite)

**Interfaces:**
- Produces: `getConfig().enrichTemporalMaxAgeMin: number` (default 15), `getConfig().enrichEvergreenStaleGraceHours: number` (default 24); optional fields `SearchResultItem.content_cached?: boolean`, `.content_cached_at?: string`, `.content_stale?: boolean`; `ResearchSource.content_cached?: boolean`, `.content_cached_at?: string`, `.content_stale?: boolean`; `ResearchInput.force_refresh?: boolean`.

- [ ] **Step 1: Write failing config tests** in `tests/unit/config.test.ts`: unset → 15 and 24; `WIGOLO_ENRICH_TEMPORAL_MAX_AGE_MIN=0` → 0 (0 is legal, must not fall back to default); `WIGOLO_ENRICH_EVERGREEN_STALE_GRACE_HOURS=72` → 72.
- [ ] **Step 2: Run to verify failure** — `npx vitest run tests/unit/config.test.ts`; Expected: FAIL (keys undefined).
- [ ] **Step 3: Add the two keys** to the Config interface and loader using `envInt('WIGOLO_ENRICH_TEMPORAL_MAX_AGE_MIN', 15, settings, 'enrichTemporalMaxAgeMin')` and `envInt('WIGOLO_ENRICH_EVERGREEN_STALE_GRACE_HOURS', 24, settings, 'enrichEvergreenStaleGraceHours')`, each with a one-line comment naming the consumer (`search enrichment + research source gathering`). Add the type fields listed in Interfaces (doc comment: cache-serve provenance flags, set only by the enrichment cache).
- [ ] **Step 4: Run to verify pass** — same command; Expected: PASS.
- [ ] **Step 5: Commit** `git add src/config.ts src/types.ts tests/unit/config.test.ts && git commit` — `feat(search): config knobs + provenance fields for enrichment cache reads`

### Task 2: Shared helper `lookupEnrichmentCache`

**Files:**
- Create: `src/search/enrich-cache.ts`
- Test: `tests/unit/search/enrich-cache.test.ts` (new)

**Interfaces:**
- Consumes: `getCachedContent(url): CachedContent | null`, `isCacheUsable(cached, {staleMaxSeconds}): {usable, stale}` from `src/cache/store.js`; `getConfig()` from Task 1.
- Produces: `export interface EnrichCacheHit { markdown: string; cachedAt: string; stale: boolean }` and `export function lookupEnrichmentCache(url: string, opts: { temporal: boolean }): EnrichCacheHit | null` (reads both Task-1 config values internally; null = caller must fetch).

- [ ] **Step 1: Write the failing test matrix** in `tests/unit/search/enrich-cache.test.ts`, mocking `../../src/cache/store.js` (`getCachedContent`, `isCacheUsable` passthrough or fake rows following `CachedContent` shape: `fetchedAt` ISO UTC, `expiresAt`, `markdown`, `contentCompleteness`):
  - evergreen + fresh usable row → hit `{stale:false}`, no router touched (helper has no router dep; assert returned markdown);
  - evergreen + expired-within-grace → hit `{stale:true}`;
  - evergreen + expired beyond grace → null;
  - temporal + row age ≤ 15 min → hit `{stale:false}`;
  - temporal + row age 16 min → null;
  - temporal + `enrichTemporalMaxAgeMin=0` → null (tier disabled);
  - shell row (`contentCompleteness.level==='shell'`) → null on both tiers;
  - blank/whitespace markdown → null;
  - `expiresAt === null` legacy row → evergreen hit; temporal hit only when `fetchedAt` young;
  - unparseable `fetchedAt` on temporal → null; on evergreen → hit.
- [ ] **Step 2: Run to verify failure** — `npx vitest run tests/unit/search/enrich-cache.test.ts`; Expected: FAIL (module not found).
- [ ] **Step 3: Implement** `lookupEnrichmentCache` in `src/search/enrich-cache.ts`: `getCachedContent(url)` → null if no row; reject blank markdown; reject `shell` level; then tier: temporal → require `isCacheUsable(row, {staleMaxSeconds: 0}).usable && !stale` AND `maxAgeMin > 0 && (Date.now() - Date.parse(row.fetchedAt)) <= maxAgeMin*60_000` with `Number.isNaN(Date.parse(...)) → null`; evergreen → `isCacheUsable(row, {staleMaxSeconds: graceHours*3600}).usable` (stale flag passed through). Return `{ markdown: row.markdown, cachedAt: row.fetchedAt, stale }`.
- [ ] **Step 4: Run to verify pass** — same command; Expected: all PASS.
- [ ] **Step 5: Commit** — `feat(search): intent-keyed enrichment cache helper`

### Task 3: Wire into search enrichment

**Files:**
- Modify: `src/search/content-fetch.ts` (`FetchContentContext` :13-58, `doFetchAndExtract` :151-186)
- Modify: `src/search/core/core-provider.ts` (`fetchContentForResults` call :756-771)
- Test: `tests/unit/search/content-fetch.test.ts` (extend; reuse its router mock pattern)

**Interfaces:**
- Consumes: `lookupEnrichmentCache` (Task 2).
- Produces: `FetchContentContext.temporal: boolean` (required); core-provider computes it.

- [ ] **Step 1: Write failing tests** in `tests/unit/search/content-fetch.test.ts` with `vi.mock('../../src/search/enrich-cache.js')` (update the existing `FetchContentContext` literals in this file to include `temporal: false` — vitest strips types, so a missing field would silently read as evergreen):
  - hit returned → `router.fetch` NOT called, `result.markdown_content` = cached markdown, `content_cached === true`, `content_cached_at` set, `content_stale` only when hit.stale, and embedding service `embedAsync` NOT called;
  - miss → current live path unchanged (router called, `cacheContent` + embed called);
  - hit + `ctx.maxContentChars=50` → served markdown truncated via the same `truncateSmartly` path (assert length/truncation behavior as the existing fresh-path test does);
  - `ctx.forceRefresh === true` → `lookupEnrichmentCache` NOT called.
- [ ] **Step 2: Run to verify failure** — `npx vitest run tests/unit/search/content-fetch.test.ts`; Expected: new tests FAIL.
- [ ] **Step 3: Implement:** add `temporal: boolean` to `FetchContentContext`; in `doFetchAndExtract`, before `router.fetch`: `if (!ctx.forceRefresh) { const hit = lookupEnrichmentCache(url, { temporal: ctx.temporal }); if (hit) return ctx.maxContentChars !== undefined ? truncateSmartly(hit.markdown, ctx.maxContentChars) : hit.markdown; }` — and the caller stamps the flags: make the return an object or stamp in `doFetchAndExtract` via a side channel (simplest: `doFetchAndExtract` returns `{ content, cached, cachedAt, stale }` and `fetchOne`/`fetchContentForResults` propagate onto the result — pick one, keep `SingleFetch` shape extended accordingly).
- [ ] **Step 4: In core-provider :756**, pass `temporal: queries.some(hasTemporalIntent)` into the context (import already present at :24).
- [ ] **Step 5: Run to verify pass** — `npx vitest run tests/unit/search/content-fetch.test.ts tests/unit/research/`; Expected: PASS.
- [ ] **Step 6: Commit** — `feat(search): enrichment stage serves eligible url_cache rows`

### Task 4: Wire into research + docs

**Files:**
- Modify: `src/research/pipeline.ts` (`fetchSources` :409-444, call site :236, thread `input.force_refresh`)
- Modify: `src/tools/research.ts` (pass `force_refresh` from input)
- Modify: `docs/configuration.md` (env table: two new rows), `CHANGELOG.md` (Unreleased → Added)
- Test: `tests/unit/research/pipeline.test.ts` or a new `tests/unit/research/pipeline-enrich-cache.test.ts`

**Interfaces:**
- Consumes: `lookupEnrichmentCache` (Task 2), `hasTemporalIntent`, `ResearchInput.force_refresh` (Task 1).
- Produces: `fetchSources(router, merged, opts: { temporal: boolean; forceRefresh: boolean })`.

- [ ] **Step 1: Write failing tests**: cache hit → `router.fetch` not called for that URL, `ResearchSource.content_cached === true` (+ `content_stale` when flagged), no `embedAsync`; temporal question (`"latest ..."`) with an old row → live fetch; `force_refresh: true` → `lookupEnrichmentCache` never called.
- [ ] **Step 2: Run to verify failure** — `npx vitest run tests/unit/research/pipeline-enrich-cache.test.ts`; Expected: FAIL.
- [ ] **Step 3: Implement** in `fetchSources`: options param added; per-URL, when `!opts.forceRefresh`, consult `lookupEnrichmentCache(result.url, { temporal: opts.temporal })` before the `router.fetch` race; on hit return the source with the flags set and `fetched: true`. Call site :236 passes `{ temporal: hasTemporalIntent(input.question) || subQueries.some(hasTemporalIntent), forceRefresh: input.force_refresh ?? false }`. Wire `force_refresh` through `src/tools/research.ts` input handling.
- [ ] **Step 4: Run to verify pass** — same command; then full `npm run lint && npx vitest run`.
- [ ] **Step 5: Docs** — add the two env rows to `docs/configuration.md` and a CHANGELOG Unreleased/Added entry.
- [ ] **Step 6: Commit** — `feat(research): source gathering honors the enrichment cache`
