# FORK.md — local changes vs upstream

Our fork: `randomm/wigolo` · upstream: `KnockOutEZ/wigolo` · license: AGPL-3.0 (+ commercial dual).

**Upstream is `https://github.com/KnockOutEZ/wigolo` — known by URL only.**
Deliberately the working clone carries NO `upstream` git remote: an `upstream`
remote was removed 2026-11-25 after tooling resolved it as the ticket target and
filed fork-internal roadmap tickets into upstream's issue tracker. (Exception:
the `wigolo-fork` maintenance tool's own clone under `~/wigolo-fork` keeps a
fetch-only `upstream` remote by design — that is its sync plumbing, not a
ticket destination.) For any upstream
sync, fast-forward or reconciliation, fetch by URL explicitly (below), or add a
temporary remote named something other than `upstream` and remove it after.
Note the inherited `README.md` badges/links still name upstream's tracker —
that is upstream's document, not our tracker policy.

**Tracker policy: all tickets for this project's work are filed into
`randomm/wigolo` — never into upstream.** Upstream issues are reserved for
genuine bug reports we *choose* to hand to the maintainer (posture below), and
each one is an explicit human decision. When a plan driver or agent files an
issue, verify the resulting URL lands on `randomm/wigolo` before considering
the ticket filed.

**Branch model (decided 2026-10-31)**

- `main` — our build: upstream + our commits on top. Everything we run and
  install comes from here.
- Upstream sync ritual (by URL — there is no `upstream` remote, see above):
  ```bash
  git fetch https://github.com/KnockOutEZ/wigolo.git main
  git rebase FETCH_HEAD             # replays our commits onto latest upstream
  npx vitest run tests/unit/search/engines tests/unit/search/core tests/unit/embedding tests/unit/fetch
  npm run build && npm install -g .
  launchctl kickstart -k gui/$(id -u)/com.trailopeners.wigolo
  git push --force-with-lease origin main
  ```
  Rebase rewrites our commit SHAs — expected on a personal fork. If a rebase
  breaks, the pre-sync state is one `git rebase --abort` away; tag before
  syncing when unsure: `git tag pre-sync-$(date +%F)`.
- `fix/*` — scratch branches while a fix is in flight; land on `main`, delete.

**Contribution posture:** upstream `CONTRIBUTING.md` auto-applies a CLA granting
the maintainer an irrevocable right to relicense any PR contribution for their
commercial offering. Default = keep fixes here, file upstream *issues* with
repros only. PRs require an explicit human decision each time.

## Divergences (all on `main`)

**Sync point: upstream v0.4.0 — release tag `aa73546e` (2026-12-14).** The
2026-12-21 sync replayed every surviving fork commit onto v0.4.0 per-commit
(49 candidates: 26 KEEP_REBASE, 14 KEEP_AS_IS, 9 UPDATE_REWRITE, 0 dropped;
upstream main's 19 post-tag commits deliberately excluded — see the sync plan
under `docs/superpowers/plans/2026-12-21-upstream-sync-v040.md`). Landing is by
PR; the agent never force-pushes `main`.

### ORT resource caps + fastembed batch bound

| File area | Change | Why | Merge-conflict risk |
|---|---|---|---|
| `src/util/onnx-threads.ts` + `src/config.ts` | `WIGOLO_ONNX_THREADS` caps the ORT intra-op pool (embedder + reranker), applied before model load | ORT sizes the pool from host CPUs, ignores container CFS quota: 32-thread host + `--cpus=4` → embedding 37s vs 3.7s, rerank 99s vs 11s, event-loop starvation → fetch timeouts | low |
| `src/embedding/fastembed-provider.ts` | `FASTEMBED_MAX_BATCH = 8` bounds the embed batch arena | unbounded batches × bounded cores OOM-killed the container | medium — upstream touches idle-unload/generation here |

(rerank scoring batches: upstream `ba0341c3` shipped `RERANK_BATCH_SIZE = 8` —
the fork's twin was dropped as already-upstream.)

### egress-proxy delegation (self-hosted containers)

| File area | Change | Why | Merge-conflict risk |
|---|---|---|---|
| `src/fetch/*` (http-client, browser-pool, tls-tier, playwright-tier, router) | opt-in egress delegation: resolved-IP SSRF enforcement delegated to the operator proxy (`WIGOLO_EGRESS_PROXY_ENFORCES_SSRF`); HTTP/TLS/PDF paths and the daemon Playwright go through it; a direct (non-delegated) browser egress attempt **refuses** instead of leaking; explicit `ProxyAgent` beats upstream's `EnvHttpProxyAgent`; under delegation **every** hop — loopback and IP literals included — goes through the proxy, upstream's loopback/`NO_PROXY` exemptions do not apply | safe egress for self-hosted agents behind a squid; a browser that ignores the proxy would silently defeat the whole model | medium — fetch is an active upstream area (v0.3.6 + v0.4.0 reworked proxy-dispatcher, browser-pool and pacing around it) |
| `src/fetch/proxy-dispatcher.ts` | under `USE_PROXY`+`PROXY_URL` the global agent's `NO_PROXY` = loopback ∪ the operator's `NO_PROXY` (upstream pins it to loopback alone, which starves the plain `fetch()` calls to container sidecars — searxng, TEI — behind a fail-closed proxy); the fetch tier's delegated contract is untouched (its own `ProxyAgent` proxies every hop regardless) | containers reach sidecars by plain fetch; squid refuses their private addresses | medium — file is new upstream v0.3.6 plumbing |
| `src/fetch/tls-session.ts` + `tls-tier.ts` (`WreqCreateSession`) | under delegation `EngineSession` mints its wreq-js session on the delegated proxy (explicit `proxy`, so `NO_PROXY` cannot send a hop direct), its plain fallback uses the same proxy, and a misconfigured delegation refuses every engine request; outside delegation upstream's rule stands: a proxied engine request goes out plain | upstream skips the impersonating tier behind any proxy, so DuckDuckGo challenged production's plain requests and rested for ten minutes at a time | medium — upstream reworks engine sessions often |
| `src/search/engines/duckduckgo.ts` | a challenged (202) form POST retries exactly once as a plain lite GET with the same fields; the fallback must answer 2xx/3xx with results or the challenge stands (error statuses go to `engineHttpError`, retryable); a plain POST is often challenged | safety net since the session itself goes through the delegated proxy (row above): it still matters when the tier is unavailable or a session is challenged | medium — engine is an active upstream area |

### engine disable list (`WIGOLO_DISABLE_ENGINES`)

| File area | Change | Why | Merge-conflict risk |
|---|---|---|---|
| `src/config.ts` (`parseDisabledEngines`/`filterDisabledEngines`/`filterDisabledEngineList`) | roster filtering applied to every vertical roster, the hybrid/CLI rosters (#28), and the merged built-in+plugin roster (upstream appends plugins AFTER the built-in filter — the fork re-filters post-merge); unknown tokens are kept (they can only match plugin-loaded names) | operator control: take any engine out of the pool, including plugins | low-medium — upstream #740 made mojeek/marginalia/mwmbl opt-in; the two mechanisms compose: **disable beats opt-in** (a disabled engine is absent from every roster, so `search_engines` cannot name it back — pinned in `opt-in-engines.test.ts`) |
| `tests/unit/search/engine-disable*.test.ts` | goldens pin the post-v0.4.0 roster (opt-in flags, mwmbl, `bing_browser` last-resort lane in `SEARCH_ENGINE_NAMES`) | locks across rebases | none |

### engine fixes (arxiv / dblp / openreview)

| File | Change | Why |
|---|---|---|
| `src/search/engines/arxiv.ts` | HTTPS URL, static identifying UA, `engineHttpError` mapping, 3 s min-interval pacing floor | arXiv throttles keyless scrapers; plain HTTP + no UA invited 403s |
| `src/search/engines/dblp.ts` | static identifying UA; HTTP 202 (Anubis bot challenge) raises `EngineChallengeError` → engine rests instead of retry-storming | upstream deleted the UA pool and added the challenge class; rest-on-challenge is the at-least-equal port |
| `src/search/engines/openreview.ts` | sends `term`, not legacy `query` | api2 rejects `query` with 400 |

### enrichment cache reads (`WIGOLO_ENRICH_*`) — fork feature

`src/search/enrich-cache.ts` + call sites in `src/search/content-fetch.ts` and
`src/research/pipeline.ts` (and the legacy orchestrator): the search
result-enrichment stage and research source gathering serve eligible
`url_cache` rows instead of re-fetching/re-rendering pages they already hold.
Intent-keyed two-tier policy: temporal-intent queries accept only rows inside
`WIGOLO_ENRICH_TEMPORAL_MAX_AGE_MIN` (default 15; `0` disables); evergreen
queries accept stale-within-grace rows (`WIGOLO_ENRICH_EVERGREEN_STALE_GRACE_HOURS`,
default 24) flagged `content_stale` (+ `content_cached`/`content_cached_at`).
Never served: blank markdown, `shell`-labelled captures, error-status rows,
budget-clipped (`enrichTruncated`) rows. **Read-gated:** serving happens only
on calls that read pages (`read: 1`-`3`, `answer`/`stream_answer`,
`include_full_markdown: true`, `search_depth: deep`); `read: 0`, `fast` and
images searches never consult it, and cache-provenance flags are stripped
with the body wherever upstream strips page text (`page-read.ts`,
`core-provider.ts`, `searxng-orchestrator.ts`). `force_refresh: true` (also
new on `research`) bypasses. Upstream writes `url_cache` but never reads it —
expect these files on every rebase.

### remote reranker TEI contract (`WIGOLO_RERANK_API_FORMAT=cohere\|tei`)

`src/search/reranker/remote-rerank-provider.ts`: `tei` speaks Text Embeddings
Inference natively (`{query, texts}` in, bare `[{index, score}]` out, base URL
at the TEI root — no `/v1`). Upstream ships only the Cohere-shaped contract.

### agent-facing search and fetch improvements

| Files | Change | Why | Merge-conflict risk |
|---|---|---|---|
| `src/tools/fetch.ts`, `src/search/{tokens,truncate}.ts`, `src/extraction/markdown.ts` | `start_index` / `total_chars` / `next_start_index` windows and opt-in `link_details` | an agent could not read past the output budget, and links came without text | high in `tools/fetch.ts` (the budget code is restructured), medium elsewhere |
| `src/search/engine-pool.ts` (new), `src/plugins/runtime.ts` (new), `src/server.ts`, `src/cli/{tool-run,shell}.ts`, `src/research/pipeline.ts` | one direct engine pool derived from `getGeneralEngines()` | the hand-written Bing + DuckDuckGo pools skipped engine rests, pacing and plugins | medium: upstream still builds bare pools in these files |
| `src/agent/{executor,pipeline}.ts`, `src/tools/agent.ts` | enrichment-cache reads, `force_refresh`, URL guard before every fetch, abort on timeout | `agent` re-fetched pages the cache already held | medium |
| `src/search/core/{orchestrator,core-provider}.ts`, `src/search/core/engine-base.ts` | no in-call retry after `Retry-After`; the last-resort lane is capped by the search deadline; `research` cancels searches it no longer waits for | wasted requests kept engines rate-limited | medium |
| `src/tools/diff.ts`, `src/cache/store.ts`, `src/repl/commands/diff.ts`, `src/daemon/rest/dispatch.ts` | `content_hash` lookup; cached side read before an uncapped live fetch; same behaviour on every transport | `content_hash` was advertised but ignored, and the shell diffed a page against itself | medium |
| `src/server/tool-schemas.ts`, `sdks/` | schemas and SDK manifests match what the server accepts | drift | high: upstream edits these every release |
| `src/search/validator.ts`, `src/fetch/redirect-headers.ts` (new), `src/fetch/{http-client,tls-tier}.ts` | guarded link validation; all credential headers dropped on cross-origin redirects | private-network requests and leaked `Authorization` headers | medium |
| `src/tools/{extract,crawl}.ts`, `src/fetch/playwright-tier.ts`, `src/crawl/sitemap-first.ts` | target guard on stealth extract, on the stealth browser's landing page and on every crawled URL; sitemap recursion bounded | stealth extract could open local files; a sitemap could name private hosts | medium |
| `src/search/{site-operator,failure-advice}.ts` (new), `src/tools/search.ts` | `site:` lifted into the domain filters; `next_step` / `retry_after_seconds` on a search without results | most fallback engines ignore `site:`; agents reworded and resent failed searches, which kept engines blocked | low: both hang off the thin `handleSearch` |
| `src/search/{multi-query,searxng}.ts`, `src/search/hybrid/router.ts`, `src/search/core/verticals/general.ts` | one fallback request per query, sidecar only; the sidecar's blocked engines are reported; DuckDuckGo spaced 6 s | the fallback sent up to ten requests per search and got every engine blocked | medium: four upstream test files switch the variants back on |
| `src/search/legacy/searxng-orchestrator.ts` | no `time_range` added for recency queries | the aggregator silently skips engines without a time filter, which were the ones still answering | low: one line removed |
| `src/search/language-filter.ts` (`demoteOtherLanguages`), called in `src/search/searxng.ts`, `src/search/legacy/searxng-orchestrator.ts`, `src/search/hybrid/merge.ts` | sidecar pages clearly in another language go below the rest, before each cut | upstream's filter accepts every Latin-script language for an English search | low: one appended function and four call sites |
| `src/search/engines/wikipedia.ts` | full-text `list=search` instead of `opensearch`, own spacing, operators handled; `asksNothing` tells the pacing wrapper that no request will be sent | title completion finds nothing for a sentence | medium: the file is rewritten |
| `src/search/partial-index.ts` (new), `src/search/hybrid/{signals,merge}.ts`, `src/search/core/{orchestrator,core-provider}.ts` | results only from a `partialIndex` engine do not count as the web having answered: new signal `partial_index_only`, half weight and no authority boost unless the caller names the engine or site, not cached, not counted for agreement or pool health | full-text search finds an article for nearly any query, which kept the fallback silent | medium: small edits in two busy files |
| `src/search/core/engine-base.ts` (`noPaceWait`), `src/search/status.ts` | beside web engines, a `partialIndex` engine with no paced slot free is skipped at once and counted as `not_needed`, unless the caller names it | its 6-second gap held up every second search | low |
| `src/search/hybrid/router.ts` | when core had no results or only `partialIndex` ones and the sidecar did, core's `warning` and `notice` are dropped and the sidecar's answer, evidence and citations are used; if they cite a page not in `results`, they are written again from the merged rows | clients forward these texts to agents, which then distrusted good results | low: one block after the merge |
| `src/search/engines/kagi.ts`, `src/cache/paid-usage.ts`, `src/search/hybrid/paid-step.ts` (new), `src/search/hybrid/{router,merge}.ts`, `noResultCache` in `src/search/legacy/searxng-orchestrator.ts`, migration `fork-002-paid-usage` | Kagi as a paid last step with daily and monthly limits (ADR-0005) | weak or blocked free engines had no fallback that answers | medium: `searchBatch` is split into `mergeFallback`, `runPaidStep` and the free part |
| `src/search/find-similar.ts` | a stage error from the router counts as a failed fetch, and the fallback takes the words of the address | the fallback gave the whole address to an extractor that removes addresses | low |
| `src/search/status.ts`, `src/server.ts`, `src/daemon/rest/{limits,router,errors}.ts` | failed searches and dead pages are MCP results, not tool errors; short queue before a 429 | agent hosts pause a server after a few tool errors | medium |
| `src/extraction/raw-body.ts` (new), `src/extraction/v1/{extract-provider,site-extractors}.ts`, `src/cache/{store,migrations/runner}.ts` | non-HTML bodies bypass the HTML extractor; `getCachedContent` treats an older row the extractor damaged as a miss unless `allowMangled` is set; new rows carry `fork_raw_bodies = 1` (migration `fork-001-raw-bodies-marker`) | JSON and source files arrived collapsed and escaped | low: one branch in the provider, one check in `getCachedContent`; the check can go once the old rows have expired |
| `src/fetch/{http-client,router,politeness,tls-tier,error-describe}.ts`, `throwIfStageError` calls in `src/{agent/executor,research/pipeline}.ts` and `src/tools/{cache,crawl,extract}.ts` | a 429 reaches the router with its headers, parks the host and leaves the router labelled `http_429`; `waitForHost` lets a caller wait out a short pause; a 429 without `Retry-After` parks for 5 s, doubling, not 60 s; the low-density wall rule skips 429 | the HTTP client threw 429s away, so upstream's `Retry-After` branch never ran | medium: four upstream tests pinned the old behaviour (`http-client`, `tls-tier`, `challenge-status-distinguishable`, `politeness`) |
| `src/crawl/crawler.ts` (`CrawlFailures`, `fetchPatiently`), `src/tools/crawl.ts` | a crawl waits out a short 429 pause and reports the pages it could not get | one 429 lost every page still in the queue | low: one call in each crawl loop |
| `src/fetch/router.ts` (`preferBrowser`, `ensureStats`) | the SPA-shell test runs on HTML only; a learned browser preference ends after an hour | one `[]` from an API moved the whole domain to the browser until restart | low: `preferBrowser` replaces upstream's `stats.preferPlaywright = true` lines |
| `src/tools/fetch.ts` (`httpError`, `emptyErrorPage`) | a near-empty HTML error page is `http_<status>` with a next step, live and from the cache | agents took `403 Forbidden` for an article | medium: four upstream test files got longer error bodies |

In-flight HTTP engine requests are deliberately not aborted at the pool's soft
deadline: their own timeout bounds them, and the real outcome feeds the health ledger.

After a rebase:

```bash
npx vitest run tests/unit/tools tests/unit/agent tests/unit/research tests/unit/search \
  tests/unit/fetch/redirect-credentials.test.ts tests/unit/server tests/unit/extraction/link-details.test.ts
(cd sdks/typescript && npx vitest run)
```

### Known upstream gaps (candidates for issue reports, no PRs)

1. `hasTemporalIntent` misses "current stable <X> version" → no recency boost;
   stale v5/v6 release pages rank ~0.94 for current-version queries.

## Local runtime (outside the repo — not part of any merge)

- Global install is **this fork** (`npm install -g .` from a built checkout;
  build first: `npm run build`). Verify: `wigolo --version` + daemon path below.
- launchd `~/Library/LaunchAgents/com.trailopeners.wigolo.plist` runs
  `.../fnm/.../bin/wigolo serve --port 3333` (fork binary, not `npx -y wigolo`
  which resolves to the registry build). Env: b200 OpenAI-compatible endpoint,
  `WIGOLO_LLM_MODEL=qwen3.8-flash-next`. Backup of pre-fix plist:
  `com.trailopeners.wigolo.plist.bak-20261031`. ⚠ plist holds the API key in
  plaintext — migrate to keychain (`wigolo` stores provider keys under
  keychain service `wigolo-openai`, which **shadows** env vars: keychain → file → env).
- Benchmark harness + findings: `/tmp/bench/` (ephemeral) and
  `~/wigolo-alternatives-benchmark-2026-10-31.md` (durable).
