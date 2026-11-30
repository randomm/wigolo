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

**Current sync point (updated 2026-11-30):** upstream `main` @ tag `v0.3.2`
(2026-11-23 release). `main` = that base + the fork commits documented below.

### ORT resource + egress-proxy hardening (from `halo/v0.3.1`, cherry-picked 2026-10-31)

| File area | Change | Why | Merge-conflict risk |
|---|---|---|---|
| `src/util/onnx-threads.ts` + `src/config.ts` | `WIGOLO_ONNX_THREADS` caps ORT intra-op pool (embedder + reranker) | ORT sizes pool from host CPUs, ignores container CFS quota: 32-thread host + `--cpus=4` → embedding 37s vs 3.7s, rerank 99s vs 11s, event-loop starvation → fetch timeouts | low |
| `src/embedding/fastembed-provider.ts` | fastembed batch cap; threads applied before model load | ORT memory arena stays bounded | medium — upstream touches idle-unload/generation logic here (conflict resolved once already) |
| `src/search/reranker/transformers-rerank-provider.ts` | score in batches | bounded ORT arena | low |
| `src/fetch/*` (3 commits) | opt-in egress proxy: resolved-IP SSRF enforcement delegated to proxy; TLS tier + PDF probe routed via it; daemon Playwright launched through it; direct browser egress refused | safe egress for self-hosted agents | medium — fetch is an active upstream area |

`halo/v0.2.1` was checked: its commits are earlier twins of the above
(the `amend!` commit only deleted pre-v0.3.1 code we never had) and the #630
pre-aborted-signal guard is already upstream. Nothing lost from that branch.

### bing bait-SERP guard + thin_pool gate (commit `93d74858`)

| File | Change | Why | Merge-conflict risk |
|---|---|---|---|
| `src/search/engines/bing.ts` | New exported `looksLikeBaitSerp()`; `search()` drops bait SERPs (mean `lexicalAlignment` < 0.05 over ≥3 results) after one UA-rotation refetch | Bing intermittently serves cookieless scrapers HTTP-200 bait SERPs (verified 2026-10-31: prediction-market/telecom pages for a Node.js query). Parser fine; only relevance fake | medium — upstream touches bing retry/UA logic |
| `src/search/core/core-provider.ts` | Zero-lexical junk-floor gate fires on `thin_pool` too, not only `pool_collapsed` | Live incident was thin_pool-shaped (DDG rate-limited + bing bait, ≤2 contributors): collapse-only gate stayed inert, top-1 exemption surfaced confident junk, `research` snowballed it | low — one predicate, well-commented |
| `tests/unit/search/engines/bing-bait.test.ts` | New table-driven tests incl. live fixture | Locks bait shape; keeps fix honest across rebases | none (new file) |

After every rebase on upstream: `npx vitest run tests/unit/search/engines/bing-*.test.ts tests/unit/search/core/core-provider-score-floor.test.ts tests/unit/search/core/score-floor*.test.ts tests/unit/search/degraded-recovery.test.ts`

### Wave-1 upstream picks (cherry-picked 2026-11-24 from upstream main @ post-v0.3.1)

| Upstream commit | Change | Conflict surface |
|---|---|---|
| `f472544b` | Query words can no longer match `Object.prototype` keys in search/extraction lookup tables (fixes #683) | CHANGELOG only |
| `1626ea4b` | OpenAI-compatible remote embeddings endpoint: `WIGOLO_EMBEDDING_API_BASE`/`_API_KEY`/`_REQUEST_TIMEOUT_MS` (#674) | `src/config.ts` config-key block: kept both our `onnxThreads` line and the three new keys |
| `22ac8fed` | Remote-embed follow-up: input trim, positive-int timeout fallback, model-scoped cache search (fixes #674) | CHANGELOG, config helper block, config test — all add/add |
| `7f6fe10a` | Fetch response-body size cap via `readCapped` + `WIGOLO_MAX_RESPONSE_BYTES` | `http-client`/`tls-tier`/`router`: kept BOTH our egress-proxy guards/imports and upstream's cap guards (complementary throws) |
| `5144ab4b` | Docs scoping for the cap + `readCapped` docblocks | none |
| `b7822965` (#696) | Proxy credentials with a stray `%` reach the browser as typed (fixes #695) | CHANGELOG only |

Follow-up fix commit `4ccb8392`: the `envInt→envPositiveInt` swap for
`embeddingRequestTimeoutMs` was lost during 22ac8fed conflict resolution;
upstream's own test caught it. After future rebases, re-check this line.

### plugin engines respect the disable list (post-v0.3.2 rebase)

| File | Change | Why | Merge-conflict risk |
|---|---|---|---|
| `src/search/core/verticals/general.ts` | `getGeneralEngines()` re-filters the merged built-in+plugin roster through `filterDisabledEngines` | Upstream `cba8623c` appends plugin engines AFTER the built-in filter runs — without this, `WIGOLO_DISABLE_ENGINES` cannot take a plugin engine out of the pool | low — one line, commented `// halo:` |
| `src/config.ts` (`parseDisabledEngines`) | Unknown tokens are KEPT in `searchDisabledEngines` (warn reworded: "apply only to plugin-loaded engines") instead of dropped | Plugin engine names are not in the built-in `SEARCH_ENGINE_NAMES` registry; an unknown token can only match an engine whose `name` equals it, so typos stay inert | low — one predicate + message; contract pin in `engine-disable-verticals.test.ts` (d) updated to match |
| `tests/unit/search/engine-disable-plugins.test.ts` | New RED→GREEN suite (drop / keep / empty-roster-guard) | Locks the behavior across rebases | none (new file) |

Known upstream gaps found while debugging (candidates for issue reports, no PRs):
1. `research` has no cache-bypass flag (`search` has `--force-refresh`); a
   poisoned local cache re-serves junk into synthesis indefinitely.
   **Closed in our fork 2026-11-30** by the enrichment cache-read work
   (PR #30): `research` gained `force_refresh`, and cache serves refuse
   shell-labelled, blank, and budget-clipped rows. Still open upstream.
2. `hasTemporalIntent` misses "current stable <X> version" → no recency boost;
   stale v5/v6 release pages rank ~0.94 for current-version queries.

### Enrichment cache reads — intent-keyed two-tier serving (PR #30, fork-only feature, 2026-11-30)

Upstream's enrichment paths are write-only against `url_cache`: the search
result-enrichment stage and research source gathering fetch every candidate
live on every run, while the `fetch` tool already gates on cached copies.
This feature adds the missing reads, tiered by the query's temporal shape —
no upstream equivalent exists, so **conflicts in these files are ours to
resolve, not to cede**: a merge that silently drops the cache-first read
reintroduces the re-fetch-on-every-run waste with no test failure upstream.

| File area | Change | Why | Merge-conflict risk |
|---|---|---|---|
| `src/search/enrich-cache.ts` (new) | `lookupEnrichmentCache(url, {temporal})`: two-tier gate shared by both enrichment writers; refuses shell/blank/budget-clipped (`enrichTruncated`) rows; fails open on store errors | single policy point for both callers | none (new file) |
| `src/search/content-fetch.ts` | `doFetchAndExtract` consults the cache before the router; stamp loop propagates `content_cached`/`content_cached_at`/`content_stale`; cache writer marks budget-clipped rows | repeat candidates serve without router call or re-embed | **high — active upstream enrichment file; every hunk of the cache-first branch must survive rebases** |
| `src/research/pipeline.ts` | `fetchSources` serves eligible rows before the router race; honors `force_refresh`; writer marks budget-clipped rows | research stops refetching sources it already holds | **high — upstream iterates on research pipeline structure often** |
| `src/search/core/core-provider.ts` + `src/search/legacy/searxng-orchestrator.ts` | pass `temporal: hasTemporalIntent(…)` into the fetch ctx | intent signal comes from the same predicate ranking already trusts | medium — core-provider has two other fork hunks already |
| `src/cache/store.ts` | `parseUtcTimestamp` exported; `cacheContent` gained optional `extraMetadata` third arg | zone-less UTC timestamps must not be `Date.parse`d (host-offset bug caught in review); clipped-row marking needs metadata from writers | medium — store is a hub file |
| `src/config.ts` + `src/types.ts` + `src/server/tool-schemas.ts` + `src/instructions.ts` | two `WIGOLO_ENRICH_*` knobs; provenance fields; `research.force_refresh` schema + guidance | operator control + agent-visible contract | low–medium |
| `docs/configuration.md`, `docs/tools.md`, `CHANGELOG.md` | user-facing docs for the above | — | low |
| `tests/unit/search/enrich-cache.test.ts` (new), `tests/unit/research/pipeline-enrich-cache.test.ts` (new), `content-fetch.test.ts`, `config.test.ts` | tier matrix, pinned-TZ zone-less-age tests, truncation parity, fail-open | locks the contract across rebases | none (new files) |

After any rebase touching `content-fetch.ts` or `pipeline.ts`, run:
`npx vitest run tests/unit/search/enrich-cache.test.ts tests/unit/research/pipeline-enrich-cache.test.ts tests/unit/search/content-fetch.test.ts`

Owner decision (noni `2026-11-30-enrichment-cache-approach`): Approach A —
staleness is subject-matter-dependent, and the query's temporal shape is the
signal ranking already trusts (same predicate as `recency-boost`), so no new
classification machinery. Design:
`docs/superpowers/specs/2026-11-30-enrichment-cache-read-design.md`; plan:
`docs/superpowers/plans/2026-11-30-enrichment-cache-read.md`.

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
## Landing mechanism (decided 2026-11-16)

Waves and fixes land on `main` via **fork PRs that only the owner merges**:

- halo (the always-on box) pushes **topic branches only** (`feat/*`, `docs/*`,
  `fix/*`) and opens PRs **against this fork's `main`** — it never pushes
  `main` and never merges. PRs here are own-fork: no upstream CLA exposure.
- Repo merge buttons are restricted to linearize-only (merge-commit and squash
  disabled; rebase/fast-forward remain) so `main` stays `upstream + our
  commits` linear and red/green commits keep their messages and trailers.
- Branches are kept rebased on `origin/main` while in flight; GitHub
  auto-deletes the topic branch on merge.
- Review evidence (red/green proofs, mutant runs, panel triage) lives in the
  PR and branch commits. Closed PR #1 remains as the archived wave-0 round-1
  review surface.
- Upstream posture is unchanged: fixes stay in the fork, upstream gets *issues*
  with repros; an upstream PR is an explicit human decision each time (CLA).
- The Mac ritual (rebase onto upstream + `push --force-with-lease`) is for
  **upstream syncing only**, not for landing waves.
- Wave gates (`docs/decisions/ADR-0004`): the
  `merge-base --is-ancestor <wave-tip> origin/main` assert and all tag
  inputs are read from `origin/main` / peeled remote tags **after** the
  owner's merge — rebase merges rewrite SHAs, so never trust a pre-merge tip.
