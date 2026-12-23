# Upstream Sync to v0.3.6 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Rebase the fork's surviving commits from the v0.3.2 base onto upstream v0.3.6 (`8880101e`), dropping subsumed commits, so the fork's production container gains 465 upstream commits (search-status contract, DDG rework, off-query guard, fetch/proxy rework, cache write fixes) while every fork capability survives.

**Architecture:** Linear cherry-pick replay of the 36 non-merge fork commits onto `8880101e` in chronological order inside an isolated git worktree, one task per capability cluster, with per-commit verdicts (KEEP / ADAPT / DROP) adjudicated by an adversarially-verified audit (companion file `2026-12-07-upstream-sync-v036-audit.md`). Dropped commits are simply never picked; adaptations fold into the pick's conflict resolution. The result is a topic branch `sync/upstream-v0.3.6` pushed normally for CI + review; landing main on it is the owner's single force-with-lease command (constitution: this machine never force-pushes main).

**Tech Stack:** TypeScript, Node >=22, vitest, npm; git worktree + cherry-pick; gh CLI; wigolo-maint (host release tooling, Python).

**Spec:** Owner ruling `noni 2026-12-07-upstream-sync-approach-resolved` (Option A: planned rebase from the host) + audit record `docs/superpowers/plans/2026-12-07-upstream-sync-v036-audit.md`. There is no separate design doc — the audit is the adjudicated authority the plan argues from.

## Global Constraints

- Base: upstream `8880101e` = v0.3.6 tip, fetched BY URL only — no `upstream` git remote may ever be added (FORK.md policy). Verify `git cat-file -t 8880101e` = `commit`; if absent: `git fetch https://github.com/KnockOutEZ/wigolo 8880101e`.
- Never push `main`, never force-push anything. The sync branch pushes normally; main lands only via the owner's command (Task 10 hands it over).
- Hygiene: before ANY push, run the denylist scan on added lines only (`git diff -U0 origin/main...HEAD | grep '^+'`) against `.noni-state/.noni-scrub-denylist`; never print the terms; 0 hits required.
- Conventional Commits; every new commit ends with `Co-Authored-By: Claude Code <noreply@anthropic.com>`; replayed commits keep their original subject + trailer. `Fixes #N` in PR bodies only.
- No new runtime dependencies. Node >=22 everywhere (already satisfied — playwright v1.60.0-noble images run node v24.15.0).
- `tests/integration/**` libatk failures (chrome-headless-shell exit 127) are environmental on this host only; CI ubuntu is the authority (owner TODO #94). Gate verdicts use `tests/unit`.
- Do NOT touch upstream's credential guard at `src/search/core/router.ts:1437` while dropping d4fab501.
- `packages/` must have an empty diff vs `8880101e` at gate time (verified no-op).
- Worktree: `.worktrees/upstream-sync-v036`; ledger at `.superpowers/sdd/2026-12-07-upstream-sync-v036/progress.md` via the executing-plans scripts.

## Verdict table (replay manifest)

Replay = `git cherry-pick` in this exact order; **DROP** = never pick. Anchor/conflict detail for every row: same-numbered cluster section of `2026-12-07-upstream-sync-v036-audit.md`.

| # | SHA | Verdict | Task | Adaptation in one line |
|---|-----|---------|------|------------------------|
| 1 | 044b8aa1 | SKIP-EMPTY | 2 | already upstream (macos-15 CI) — `--skip` on empty |
| 3 | 8a573b01 | KEEP | 2 | FORK.md new file, auto-applies |
| 10 | b5853e32 | KEEP | 2 | FORK.md self-edit |
| 11–14 | c2d514ce 5ee31d66 62cfc695 d81026a8 | KEEP | 2 | ADRs/design/plan under fork-only docs paths |
| 15 | 5307a7c6 | KEEP | 2 | .pi/ tree upstream does not have |
| 2 | f151ecc9 | ADAPT | 5 | core-provider thin_pool hunk ONLY (core-provider.ts:629-630); DROP bing half + bing-bait.test.ts + lexicalAlignment import |
| 16 | 3ab008a7 | KEEP | 3 | new test file; its goldens die to 3693dd37's adaptation |
| 17 | 19d94270 | ADAPT | 3 | config.ts both-add (marginaliaApiKey + searchDisabledEngines); news.ts re-add filterDisabledEngines import, `cached = filterDisabledEngines(entries, 'news')` at news.ts:72 |
| 18 | 3693dd37 | ADAPT | 3 | same conflicts + test goldens → optIn/mwmbl shape, drop WIGOLO_MOJEEK_PROBE_ONLY pins |
| 20 | bc40e620 | ADAPT | 3 | ALL_VERTICAL_NAMES += 'mwmbl'; general golden + serializeRoster → optIn |
| 21 | c830863a | KEEP | 3 | code/docs/images/papers rosters byte-identical upstream |
| 22 | df76f418 | KEEP | 3 | engine-policy.test.ts new file |
| 23 | 96c23f80 | KEEP | 3 | engine-health tail-append + doctor sections; re-run reworked doctor tests |
| 24 | 6ec4f153 | DROP | — | upstream EngineChallengeError + persisted rest strictly better |
| 25 | 9447518d | ADAPT | 5 | arxiv https+UA; throw hunk restated vs `engineHttpError('arXiv', response)`; ARXIV_MIN_INTERVAL_MS after engine-base.ts:178 |
| 26 | 1d3f86f8 | ADAPT | 5 | dblp throw restated as `EngineChallengeError`; breaker pin 'other'→'challenge' |
| 27 | c29f5fa6 | KEEP | 5 | openreview `term: query` clean at :42-46 |
| 28 | d4fab501 | DROP | — | all six picks ancestors of tip; keep upstream's guard at router.ts:1437 |
| 29 | d179dad2 | KEEP+ | 3 | plugin-engine drop; at landing add 'mwmbl' to SEARCH_ENGINE_NAMES (config.ts:661-684) |
| 30 | 6f5720e2 | KEEP | 3 | case-insensitive filter, fork-owned code |
| 4 | 91c95fb8 | KEEP | 4 | FASTEMBED_MAX_BATCH=8 at fastembed-provider.ts:208 |
| 5 | ada3a047 | KEEP | 4 | onnx-threads new files; merge load-paths with upstream withDownloadLimit/markNativeSessionCreated |
| 6 | 720186f9 | DROP | — | upstream ba0341c3 RERANK_BATCH_SIZE=8 identical; fork batch test dies too |
| 7 | bf7c036f | ADAPT | 4 | egress-proxy.ts + 4 tests as-is; http-client collapse `proxied` into upstream's viaProxy branch structure (~:209); announceEgressMode after http-server.ts:235 |
| 8 | 77c710b5 | ADAPT | 4 | browser-pool startBrowser ~:389-403 + stealth ~:576-585 refusals; router retryDirectOnChallenge ~:836 guard; tls-tier rewritten — port explicit-proxy-every-hop into tlsFetch ~:302+; WEAKEST ANCHORS: anchoring pass required |
| 9 | 6bb22cdc | ADAPT | 4 | playwright-tier.ts:52 egress-mode launch, keep upstream isShuttingDown block |
| 32 | 1ab2b545 | ADAPT | 4 | disconnected handler after browser-pool.ts:402; stealthWaitQueue {wake,fail} + drain at shutdown() ~:1784; boot sweep: adapt to ownedProfilePrefix or DROP with ledgered Ruling |
| 31 | fbf7b736 | KEEP | 6 | rerankApiFormat at config.ts:128/129 + :706/707 anchors; provider + 2 test files untouched upstream |
| 33 | c087fd87 | KEEP | 6 | FORK.md self-edit |
| 34 | 68ae756f | ADAPT | 6 | configuration.md :106-107 + TEI para ~:126; CHANGELOG row under `## Unreleased` at :3, do NOT re-add v0.3.2 heading |
| 35 | 36e8ef54 | KEEP | 3 (last pick) | hybrid/CLI rosters + embed empty-doc skip; own anchor pass over config.ts/cli/shell.ts/cli/tool-run.ts/server.ts |
| 36 | 0d85751b | ADAPT | 7 | full enrichment-cache port per audit section 4 — structural restructure DROPPED, temporal OPTIONAL, strip-list extensions, read-gate tests |
| 37 | 95e9eb8a | ADAPT | 8 | FORK.md register REWRITE (drop superseded entries, sync point v0.3.6@8880101e); tools.md/config docs re-placed with read-gate wording |

(# column = position in `git log --no-merges --reverse v0.3.2..main`.)

## Review Focus

1. **Direct-egress paths after the proxy rework.** A caller forcing no-proxy (challenge retry, stealth forceNoProxy, cdp-direct, daemon browser) under `delegated` egress must get a refusal, never a direct hop — upstream rewrote every launch site under the fork commits. Pinned by: `tls-tier.egress`, `browser-pool.egress`, `router-egress`, `playwright-tier.egress`, `cdp-direct-egress-policy`, `egress-proxy-invariant` (Task 4 runs them; a missed path is a security contract breach).
2. **Default search does not enrich under `read: 0`.** A plain `search` call must not consult `lookupEnrichmentCache` and never carries `content_cached` — upstream's breaking default plus the fork's cache must compose to snippets-only, zero network reads for pages. Pinned by: new test `read:0 never calls lookupEnrichmentCache` (Task 7).
3. **Cache-provenance strip leak.** A cache-served row passing through merge/cap paths that drops `markdown_content` must also drop `content_cached`/`content_cached_at`/`content_stale`. Pinned by: new test on `withoutPageText` + `capMergedPageReads` (Task 7).
4. **Operator disable beats opt-in engines.** Disabling `mojeek`/`marginalia`/`mwmbl` by name removes them even when a caller names them, and `mwmbl` is in the name registry so it never falls through the unknown-token warn. Pinned by: engine-disable goldens + roster suites (Task 3).
5. **Failed-search contract end-to-end.** All-engines-failed ⇒ REST 502 + `status:'failed'` + reason code, CLI exit 1; and the host candidate/prod gates record it as failed, never as a stale-200 ok. Pinned by: Task 8's contract checks + wigolo-maint gate edits.

---

### Task 1: Setup — worktree, ledger, preflight

**Files:**
- Create: `.worktrees/upstream-sync-v036/` (git worktree, branch `sync/upstream-v0.3.6`)
- Create: `.superpowers/sdd/2026-12-07-upstream-sync-v036/progress.md` (via executing-plans scripts)

**Interfaces:**
- Produces: branch `sync/upstream-v0.3.6` starting at `8880101e`; the ledger every later task writes to.

- [ ] **Step 1: Commit the plan + audit companion**

```bash
git add docs/superpowers/plans/2026-12-07-upstream-sync-v036.md docs/superpowers/plans/2026-12-07-upstream-sync-v036-audit.md
git commit -m "docs(plan): upstream sync to v0.3.6 — replay manifest + audit record"
```
Expected: one commit on `main` (docs-only; allowed — docs commits follow the same PR-only rule, so push with the sync branch in Task 9, NOT separately: instead put this commit on the sync branch. Rule: do these commits AFTER branch creation, on the sync branch, and cherry-pick into main's flow via the same PR).

Decision (pre-ruled, ledger it): the plan/audit commits ride the sync branch and land with it — main is never pushed by this agent.

- [ ] **Step 2: Create the worktree and sync branch**

```bash
git worktree add .worktrees/upstream-sync-v036 -b sync/upstream-v0.3.6 8880101e
```
Expected: `HEAD is now at 8880101e`. All later tasks run with `cd .worktrees/upstream-sync-v036` semantics (absolute paths).

- [ ] **Step 3: Ledger identity + preflight rows**

Run the executing-plans `sdd-workspace` script for this plan, create `progress.md` with first line `# SDD ledger — plan: docs/superpowers/plans/2026-12-07-upstream-sync-v036.md`, and record preflight rows: tip object present (`git cat-file -t 8880101e` → `commit`), v0.3.2 ancestor of tip (already verified), the 36-commit manifest (Task 2 prints it), the untracked `.pi/ultracode/workflows/task_wave0_engine_disable_r1_triage.workflow.js` in the main worktree — leave it untracked in the main worktree (out of sync scope; ledger note).

- [ ] **Step 4: npm install in the worktree**

```bash
npm ci
```
Expected: exit 0 (lockfile is upstream's; node v24 local).

### Task 2: Replay chain part 1 — governance/docs cluster + plan commits

Picks (order): `044b8aa1`(SKIP-EMPTY) `8a573b01` `b5853e32` `c2d514ce` `5ee31d66` `62cfc695` `d81026a8` `5307a7c6`, then the plan/audit docs commit from Step 1's decision (commit it here on the sync branch, not on main).

**Files:** FORK.md, docs/decisions/, docs/superpowers/specs|plans/, .pi/ultracode/ — all fork-only paths, upstream has none of them.

**Interfaces:**
- Produces: FORK.md exists (later tasks amend it; Task 8 rewrites the register).

- [ ] **Step 1: Cherry-pick the eight commits**

```bash
git cherry-pick 044b8aa1 8a573b01 b5853e32 c2d514ce 5ee31d66 62cfc695 d81026a8 5307a7c6
```
Expected: `044b8aa1` stops as empty → `git cherry-pick --skip`; the rest apply clean (new files only).

- [ ] **Step 2: Commit plan + audit doc on the sync branch**

`git add docs/superpowers/plans/2026-12-07-upstream-sync-v036*.md && git commit -m "docs(plan): upstream sync to v0.3.6 — replay manifest + audit record"` + trailer.

- [ ] **Step 3: Verify no code touched**

```bash
git diff 8880101e..HEAD --stat -- src/ tests/ package.json
```
Expected: empty output.

- [ ] **Step 4: Ledger** `task-done` with `npx vitest run tests/unit/config.test.ts` as the smoke (cheap sanity the tree is live).

### Task 3: Engine-disable cluster replay (config + rosters + policy + hybrid/CLI)

Picks (order): `3ab008a7` `19d94270` `3693dd37` `bc40e620` `c830863a` `df76f418` `96c23f80` `d179dad2` `6f5720e2` `36e8ef54`.

**Files:**
- Modify: `src/config.ts` (SEARCH_ENGINE_NAMES + parseDisabledEngines/dropDisabledNames/filterDisabledEngineList block after `redditApiConfigured`, upstream :612→:616; interface field after `braveApiKey` :113; getConfig literal after `braveApiKey:` :688), `src/search/core/verticals/news.ts:72`, `src/search/core/verticals/general.ts:70` (+:31-34 plugins), code/docs/images/papers roster builders (byte-identical upstream), `src/search/core/engine-health.ts` tail, `src/cli/doctor.ts`, hybrid/CLI roster sites from 36e8ef54.
- Create: `tests/unit/search/engine-disable.test.ts`, `engine-disable-verticals.test.ts`, `engine-disable-plugins.test.ts`, `engine-policy.test.ts`, `36e8ef54`'s config/embed test deltas.

**Interfaces:**
- Consumes: upstream opt-in engine model (`general.ts:51,56` optIn; `news.ts:59`; orchestrator `withoutOptIn` :322-324, `applyEngineAllowlist` :327-330).
- Produces: `searchDisabledEngines` config field; `filterDisabledEngines(entries, vertical)`, `dropDisabledNames`, `filterDisabledEngineList`, `getEnginePolicy` exports later suites import.

- [ ] **Step 1: Pick 3ab008a7 (new test file, clean), then 19d94270** — resolve conflicts: config.ts (A) interface: keep upstream `marginaliaApiKey` lines :114-116 AND insert `searchDisabledEngines: string[];` after `braveApiKey: string | null;`; (B) getConfig: keep `marginaliaApiKey:` :689 AND insert `searchDisabledEngines: parseDisabledEngines(...)`; (C) news.ts: import becomes only `{ filterDisabledEngines }` from config.js (upstream deleted the getConfig import), `cached = filterDisabledEngines(entries, 'news');` at :72. `git cherry-pick --continue`.
- [ ] **Step 2: Pick 3693dd37** — same conflict resolutions; while resolved, adapt `engine-disable.test.ts`: goldens `{name:'mojeek',…,optIn:true}`, `{name:'marginalia',…,optIn:true}`, add `{name:'mwmbl',weight:0.6,secondary:true,quality:'low',optIn:true}`; `serializeRoster` copies `optIn` not `probeOnly`; delete `WIGOLO_MOJEEK_PROBE_ONLY` env-pins.
- [ ] **Step 3: Pick bc40e620** — adapt `engine-disable-verticals.test.ts`: `ALL_VERTICAL_NAMES` += `'mwmbl'`, general golden + serializeRoster optIn/mwmbl shape.
- [ ] **Step 4: Pick c830863a, df76f418, 96c23f80 clean** (roster files byte-identical; engine-health tail-append; doctor hunks disjoint from upstream's :33/:265/:497/:595/:673 edits — verify the fork anchors land after upstream's reworked `formatEngineHealthLines`).
- [ ] **Step 5: Pick d179dad2** — clean (general.ts:31-34 byte-identical); at this landing add `'mwmbl'` to `SEARCH_ENGINE_NAMES` in config.ts, stage before `--continue`.
- [ ] **Step 6: Pick 6f5720e2, then 36e8ef54** — 36e8ef54 needs an anchor pass: its `dropDisabledNames`/`filterDisabledEngineList` uses must land on the post-cluster config.ts (fork chain already replayed, so its own context mostly survives); hybrid `router.ts:126`-adjacent roster site, `src/server.ts` splice site, `src/cli/shell.ts`, `src/cli/tool-run.ts` — re-anchor by symbol, not line.
- [ ] **Step 7: Cluster suite**

```bash
npx vitest run tests/unit/search/engine-disable.test.ts tests/unit/search/engine-disable-verticals.test.ts tests/unit/search/engine-disable-plugins.test.ts tests/unit/search/engine-policy.test.ts tests/unit/search/engine-health.test.ts tests/unit/cli/doctor-engine-health.test.ts tests/unit/cli/doctor-fixes.test.ts tests/unit/config.test.ts tests/unit/embedding/embed.test.ts
```
Expected: all files PASS, 0 failures. Doctor output must render the Engine-policy section beside upstream's new resting-based health view.
- [ ] **Step 8:** `task-done` with that command.

### Task 4: Fetch / ONNX / egress / browser-zombie replay

Picks (order): `91c95fb8` `ada3a047` `bf7c036f` `77c710b5` `6bb22cdc` `1ab2b545`. (720186f9 never picked.)

**Files:**
- Create: `src/util/onnx-threads.ts` + test; `src/fetch/egress-proxy.ts` + `tests/unit/fetch/egress-proxy*.test.ts` (4) + `tests/helpers/fake-forward-proxy.ts`; egress suites `router-egress`, `browser-pool.egress`, `tls-tier.egress`, `playwright-tier.egress`, `cdp-direct-egress-policy`, `http-server.egress`.
- Modify: `src/embedding/fastembed-provider.ts` (:208 batch cap; init wrap merge), `src/search/reranker/transformers-rerank-provider.ts` (load-path wrap only — NOT the batch loop, upstream owns it), `src/config.ts` (onnxThreads after :147/:748), `src/fetch/http-client.ts` (~:209 viaProxy collapse + misconfigured throw + hopIsIpLiteral), `src/daemon/http-server.ts` (announceEgressMode after :235), `src/fetch/browser-pool.ts` (startBrowser :389-403, stealth :576-585, disconnected after :402, shutdown() :1784), `src/search/core/router.ts` (retryDirectOnChallenge ~:836, escape hatches, cdpDirect gate), `src/fetch/tls-tier.ts` (tlsFetch ~:302+), `src/fetch/playwright-tier.ts` (:52).

**Interfaces:**
- Consumes: upstream `shouldProxyHop` (http-client), `EngineSession`/tls-session (untouched by fork), `startBrowser`/`BrowserLaunchError`, `sweepStaleProfilesOnce` + `ownedProfilePrefix` (browser-reaper.ts:22-27), server.ts:107 call site.
- Produces: `egressMode()`, `egressDelegationRequested()`, `egressBrowserLaunchHardening`, `playwrightProxyOption`, `sanitizedChildEnv`, `applyOnnxThreads` — later tasks don't consume these; enrichment (Task 7) doesn't touch fetch.

- [ ] **Step 1: Pick 91c95fb8** — clean-ish: insert `export const FASTEMBED_MAX_BATCH = 8;` after `FASTEMBED_EMBED_MODEL_ID`, replace `model.embed(inputs, inputs.length)` with `model.embed(inputs, Math.min(inputs.length, FASTEMBED_MAX_BATCH))` at :208.
- [ ] **Step 2: Pick ada3a047** — merge the load-path conflicts: fastembed-provider keeps upstream `withDownloadLimit`/`markNativeSessionCreated`, becomes `applyOnnxThreads(getConfig().onnxThreads).then(() => import('fastembed'))`; transformers-rerank-provider on upstream's version: `this.loadPromise = applyOnnxThreads(getConfig().onnxThreads).then(() => withDownloadLimit(() => Promise.all([...])))` keeping `markNativeSessionCreated()` inside the model `.then`.
- [ ] **Step 3: Pick bf7c036f** — egress-proxy + tests + helper as-is; http-client: set `const proxied = egress.kind === 'delegated' || shouldProxyHop(currentUrl)` at the viaProxy line, delete fork's duplicate `!proxied &&` guards, keep misconfigured→throw pre-loop, hopIsIpLiteral invariant, explicit ProxyAgent overriding EnvHttpProxyAgent (fork ignores NO_PROXY — upstream's LOOPBACK_NO_PROXY must NOT become a direct path under delegation); http-server announce after :235.
- [ ] **Step 4: Pick 77c710b5 — the anchoring pass.** Refuse-before-launch + `...hardening` in `startBrowser` (~:391-399); stealth refusal before `const proxy = ...` (:576) + firefoxUserPrefs into baseOpts; router `retryDirectOnChallenge` guard `egressDelegationRequested() ||` (~:836); solverFetch/hostedReaderFetch skips; cdp-direct rung skip stays (rationale comment: WebRTC launch hardening, now that upstream wires --proxy-server itself); tls-tier: port delegated explicit-proxy-every-hop + misconfigured throw into the REWRITTEN tlsFetch (~:302+), reuse upstream's `shouldProxyHop` import shape. Security-critical: after resolving, grep the file for every launch/fetch site that could bypass (`forceNoProxy`, `chromium.launch`, `wreq`/fetch backend) and confirm each has a refusal or proxied dispatch.
- [ ] **Step 5: Pick 6bb22cdc** — playwright-tier.ts:52 egress-mode launch (sanitizedChildEnv + playwrightProxyOption + hardening) keeping upstream's isShuttingDown block; goto refusal on the unchanged `Promise.race([page.goto...])` in fetchPage.
- [ ] **Step 6: Pick 1ab2b545** — disconnected handler after `typePool.browser = browser;` (:402); waitQueue rejection loops (drop fork's typing hunk — upstream already `{resolve,reject}`); stealthWaitQueue `{wake,fail}` + drain in `shutdown()` (~:1784, before per-type close); check #879 double-release against upstream's shutdownSignal paths. Boot sweep: port adapted — `/proc` kill matching `ownedProfilePrefix` (`wigolo-installed-chrome-<pid>-XXXXXX`) with dead owner + OWNERLESS names, ppid==1 guard, called beside `sweepStaleProfilesOnce` at server.ts:107. **Decision point:** if the reaper (`4bd41495` guardBrowser) makes the sweep redundant, dropping it is acceptable ONLY as a ledgered `Ruling:` documenting the reaper-death gap; default is to port the adapted sweep.
- [ ] **Step 7: Cluster suites**

```bash
npx vitest run tests/unit/util/onnx-threads.test.ts tests/unit/embedding/fastembed-provider.test.ts tests/unit/embedding/fastembed-provider-batch.test.ts tests/unit/fetch/egress-proxy.test.ts tests/unit/fetch/egress-proxy-http.test.ts tests/unit/fetch/egress-proxy-dns.test.ts tests/unit/fetch/egress-proxy-invariant.test.ts tests/unit/fetch/http-client.test.ts tests/unit/fetch/router-egress.test.ts tests/unit/fetch/browser-pool.egress.test.ts tests/unit/fetch/tls-tier.egress.test.ts tests/unit/fetch/playwright-tier.egress.test.ts tests/unit/fetch/cdp-direct-egress-policy.test.ts tests/unit/daemon/http-server.egress.test.ts
```
Expected: all PASS. Review Focus 1 lives here — any failed egress refusal is a STOP (systematic-debugging, no symptom patch).
- [ ] **Step 8:** `task-done` with that command.

### Task 5: Search engines + bait/verticals replay

Picks (order): `f151ecc9` `9447518d` `1d3f86f8` `c29f5fa6`. (6ec4f153, d4fab501 never picked.)

**Files:**
- Modify: `src/search/core/core-provider.ts:629-630` (thin_pool gate), `src/search/engines/arxiv.ts` (:26 https, :29 UA header, throw hunk vs `engineHttpError`), `src/search/core/engine-base.ts` (`ARXIV_MIN_INTERVAL_MS = 3_000` after :178), `src/search/engines/papers.ts` (registration before `let cached` :16), `src/search/engines/dblp.ts` (EngineChallengeError at the 202 throw + UA rotation retained), `src/search/engines/openreview.ts:42-46` (`term: query`).
- Delete-vs-upstream: do NOT restore `tests/unit/search/engines/bing-bait.test.ts` (fork file — drop it from the f151ecc9 pick).
- Tests: arxiv/dblp/openreview suites adapt per audit; `no-plain-http.test.ts` kept as-is.

**Interfaces:**
- Consumes: upstream `EngineChallengeError` (engine-base.ts:299-304), `classifyEngineFailure` challenge key (:308-316), `registerEngineMinInterval` (:190/:394), off-query guard `src/search/core/off-query.ts`.
- Produces: thin_pool-aware `poolIsDegraded` (core-provider), arxiv throttle registration.

- [ ] **Step 1: Pick f151ecc9** — keep ONLY the core-provider hunk: replace `d.pool_degraded?.reasons?.includes('pool_collapsed'),` with `d.pool_degraded?.reasons?.some((r) => r === 'pool_collapsed' || r === 'thin_pool'),`; drop bing hunk, bing-bait.test.ts, `lexicalAlignment` import; trim the stale 'bing-engine soft-block guard' comment.
- [ ] **Step 2: Pick 9447518d** — arxiv https/UA clean; restate the throw-context hunk against `engineHttpError('arXiv', response)`; re-target arxiv.test.ts message assertions accordingly.
- [ ] **Step 3: Pick 1d3f86f8** — restate `throw new Error('DBLP blocked (bot challenge): HTTP 202')` as `throw new EngineChallengeError(...)` (import from `'../core/engine-base.js'`); dblp.test.ts breaker pin 'other'→'challenge', `rejects`-with-EngineChallengeError.
- [ ] **Step 4: Pick c29f5fa6 clean.**
- [ ] **Step 5: Cluster suite**

```bash
npx vitest run tests/unit/search/engines/arxiv.test.ts tests/unit/search/engines/dblp.test.ts tests/unit/search/engines/openreview.test.ts tests/unit/search/engines/no-plain-http.test.ts tests/unit/search/core/core-provider-score-floor.test.ts tests/unit/search/core/off-query.test.ts
```
Expected: all PASS (off-query.test.ts is upstream's own — it must still pass with the fork's thin_pool gate added; `ls` it first, if upstream named it differently match the actual name).
- [ ] **Step 6:** `task-done`.

### Task 6: Enrichment-cache port onto the read:N gate (TDD)

Pick: `0d85751b` — but this is the one commit whose replay is test-first: the three NEW regression tests are written and run RED before completing the pick's implementation, per the audit section-4 port plan.

**Files:**
- Create: `src/search/enrich-cache.ts`, `tests/unit/search/enrich-cache.test.ts`, `tests/unit/research/pipeline-enrich-cache.test.ts` + the three new regression tests (in `tests/unit/search/core/core-provider-read.test.ts` or a new `tests/unit/search/enrich-cache-strip.test.ts`).
- Modify: `src/search/content-fetch.ts` (cache branch between `: Promise<SingleFetch> {` :162 and the `router.fetch` call :163, BEFORE the isStageError guard; SingleFetch `cached?/cachedAt?/stale?`; cacheContent third arg `enrichTruncated`; stamp loop :344/:374), `src/search/core/core-provider.ts` (`temporal:` after `forceRefresh:` :722; withoutPageText :125 += 3 flags), `src/search/page-read.ts` (capMergedPageReads :72 strip list += 3 flags), `src/search/legacy/searxng-orchestrator.ts` (:389/:624 temporal + import hasTemporalIntent + its withoutPageText ~:121), `src/research/pipeline.ts` (cache branch after `try {` :413 before upstream `let timer` :414; cacheContent :432 third arg 30000; cache-hit return carries `content_completeness`; fetchedAll :236 opts), `src/cache/store.ts` (export parseUtcTimestamp :85; cacheContent extraMetadata), `src/config.ts` (WIGOLO_ENRICH_* knobs), `src/types.ts` (:571/:774/:792), `src/mcp/tool-schemas.ts` (:448-453), `src/instructions.ts` (:277-292).
- Tests: `tests/unit/search/content-fetch.test.ts` = upstream's 1037-line file + APPEND the fork's enrichment-cache describe + `vi.mock('../../../src/search/enrich-cache.js')`; DROP the fork's blanket `temporal: false` ctx edits (temporal is OPTIONAL — undefined = evergreen); never edit upstream's ~51 ctx literals.

**Interfaces:**
- Consumes: upstream `readPlan` gate (core-provider.ts:682 `if (readPages && ...)`, :256/:273-274), `isStageError` guard (:171-173), `pageReadSettled` (core-provider.ts:107), `CachedContent.httpStatus/contentCompleteness`, `hasTemporalIntent` (recency-boost.ts:63).
- Produces: `lookupEnrichmentCache(url, {temporal})`, `content_cached/content_cached_at/content_stale` fields, `EnrichCacheHit` extended with `contentCompleteness`; config `enrichTemporalMaxAgeMin: number` (15) + `enrichEvergreenStaleGraceHours: number` (24).

- [ ] **Step 1: Write the three regression tests RED first** — (a) `withoutPageText` and `capMergedPageReads` strip `content_cached`/`content_cached_at`/`content_stale` together with `markdown_content`; (b) `read: 0` core-provider path never calls `lookupEnrichmentCache` (spy assertion); (c) a cache-served row sets `pageReadSettled`. Run: `npx vitest run <the three files>` — Expected: (a) FAIL (flags leak), (c) FAIL (no stamp yet), (b) PASS-or-FAIL is acceptable for a contract pin; record which in the ledger.
- [ ] **Step 2: Pick 0d85751b**, resolving with the audit's port plan: DROP the fork's string→SingleFetch restructure (upstream already returns SingleFetch), `temporal?: boolean` OPTIONAL on FetchContentContext, cache branch inserted BEFORE the isStageError guard (hit short-circuits router.fetch — #852/#879/#853 write fixes untouched), research/pipeline keeps upstream's timer structure, store.ts hunks verbatim, config/types/tool-schemas/instructions at anchors. Fold the strip-list extensions (core-provider :125, page-read :72, legacy orchestrator ~:121) into this pick.
- [ ] **Step 3: Rebuild content-fetch test file** — upstream file + appended fork describe; run the full enrichment command from the audit:

```bash
npx vitest run tests/unit/search/enrich-cache.test.ts tests/unit/search/content-fetch.test.ts tests/unit/research/pipeline-enrich-cache.test.ts tests/unit/search/core/core-provider-read.test.ts tests/unit/config.test.ts
```
Expected: all PASS — including Step 1's regressions now GREEN.
- [ ] **Step 4:** `task-done` with that command.

### Task 7: Rerank TEI + docs/governance replay + FORK.md register rewrite

Picks (order): `fbf7b736` `c087fd87` `68ae756f`; then `95e9eb8a`'s content as a REWRITE (not a raw pick — its old claims are now wrong).

**Files:**
- Modify: `src/config.ts` (rerankApiFormat between :128/:129 interface, :706/:707 getConfig), `src/search/reranker/remote-rerank-provider.ts` (3 hunks verbatim — file byte-identical upstream), `tests/unit/config.test.ts` (new `it` after rerankApiKey block ~:311; also hosts the 36e8ef54 + WIGOLO_ENRICH_* case deltas — this is the five-commit config-test consolidation point), `tests/unit/search/remote-rerank-provider.test.ts` (append tei describe after :125), `docs/configuration.md` (rerank row :106-107, TEI para ~:126, WIGOLO_ENRICH_* rows onto upstream's expanded doc), `docs/tools.md` (read/include_content rows come from upstream; re-place fork's content_cached bullet after the post-rebase freshness_signal line with read-gate wording; research force_refresh paragraph after the unchanged params table), `CHANGELOG.md` (all fork `### Added` bullets directly under `## Unreleased` at :3, above upstream's Breaking block; never re-add a `## v0.3.2` heading), `FORK.md`.

**Interfaces:** Consumes: nothing from earlier tasks beyond replayed code. Produces: final docs state for review.

- [ ] **Step 1: Pick fbf7b736** at the line anchors above (pure offsets).
- [ ] **Step 2: Pick c087fd87** (FORK.md self-edit, clean).
- [ ] **Step 3: Pick 68ae756f** — configuration.md clean at anchors; resolve the guaranteed CHANGELOG conflict by moving the fork bullet under `## Unreleased`.
- [ ] **Step 4: FORK.md register rewrite** (replaces 95e9eb8a's raw replay): sync point `v0.3.6@8880101e`; divergence entries KEPT: egress delegation, ORT threads, fastembed batch cap, enrichment cache reads (with the `read:`-gate wording — cache serving only on read:1-3/answer/include_full_markdown/deep, never fast/images), rerank TEI format, engine disable list, arxiv/dblp/openreview fixes; entries REMOVED as superseded: wave-1 picks, rerank batching, bing bait guard, DDG 202. Note the landing mechanism unchanged (owner force-push). New commit `docs(fork): realign divergence register with upstream v0.3.6` + trailer.
- [ ] **Step 5: Docs/tests consolidation check** — grep CHANGELOG for duplicate fork bullets across the five contributing commits; confirm tools.md's `read` row (upstream) and the fork's cache bullets don't contradict; confirm configuration.md lists every fork env var added by the chain (`WIGOLO_ONNX_THREADS`, `WIGOLO_FASTEMBED_MAX_BATCH`, `WIGOLO_DISABLE_ENGINES`, `WIGOLO_EGRESS_*`/proxy vars per egress-proxy, `WIGOLO_RERANK_API_FORMAT`, `WIGOLO_ENRICH_*`, `ARXIV_MIN_INTERVAL_MS` is internal — skip).
- [ ] **Step 6: Suite**

```bash
npx vitest run tests/unit/config.test.ts tests/unit/search/remote-rerank-provider.test.ts
```
Expected: PASS.
- [ ] **Step 7:** `task-done`.

### Task 8: Ops — wigolo-maint under the new status contract + host-side checks

Edits live OUTSIDE the repo (`~/server-docs/bin/wigolo-maint`); each is diagnostics/gate hardening per the audit ops section — ledger each as its own line (host-tooling ruling).

**Files:**
- Modify: `/home/janni/server-docs/bin/wigolo-maint` L500 (`Api.search`), L618 (candidate smoke ok-gate), L660-663 (prod_watch functional).

- [ ] **Step 1: Api.search** extend dict: `"status": (d or {}).get("status"), "reason": (d or {}).get("reason") or (d or {}).get("error_reason")`.
- [ ] **Step 2: candidate smoke gate** L618 `"ok": s["http"] == 200 and s["results"] > 0 and s.get("status") in (None, "ok", "partial")`.
- [ ] **Step 3: prod_watch** L662 add `or s.get("status") == "failed"` to the fail predicate; L661 note appends `status={...} reason={...}`.
- [ ] **Step 4: Verify** `python3 -m py_compile /home/janni/server-docs/bin/wigolo-maint` — Expected: exit 0. `bash -n`-equivalent not applicable (Python).
- [ ] **Step 5: #735/#736 surface check inside the worktree** — unit-level, not live: run upstream's own status-mapping units to confirm they're green post-sync: `npx vitest run tests/unit/search/ | tail -5` plus grep `grep -rn "all_engines_failed\|some_engines_failed" src/search/status.ts` — Expected: statuses present, upstream suite green. Live-REST verification happens post-promotion via the release chain (Task 10 handoff), never against a token-bearing endpoint from tests.
- [ ] **Step 6:** `task-done` with `python3 -m py_compile ... && npx vitest run tests/unit/search/status.test.ts` (match actual upstream status test name via `ls tests/unit/search/`).

### Task 9: Full gates, hygiene, push, PR

- [ ] **Step 1: Manifest completeness** — `git log --oneline 8880101e..HEAD | wc -l` vs expected count (36 manifest − 5 never-picked + 1 docs commit + rewrite commits); diff every replayed SHA's net effect is present; `git diff 8880101e..HEAD -- packages/` → **empty** (SDK no-op assertion).
- [ ] **Step 2: Lint + build** `npm run lint && npm run build` — Expected: exit 0 both.
- [ ] **Step 3: Full unit gate** `npx vitest run tests/unit` — Expected: only the known-flaky browser-pool zombie rejection may appear (same signature as PR #30 — sanctioned single rerun if it recurs in CI); 0 real failures. Record counts verbatim in the ledger.
- [ ] **Step 4: Hygiene grep** on added lines (`git diff -U0 origin/main...HEAD | grep '^+'` piped to the denylist scan). Expected: 0 hits, terms never printed.
- [ ] **Step 5: Push + PR**

```bash
git push -u origin sync/upstream-v0.3.6
gh pr create --base main --head sync/upstream-v0.3.6 --title "sync: rebase fork onto upstream v0.3.6 (8880101e)" --body <PR body: replay manifest table verbatim, dropped-commit rationale, Review Focus list, evidence blocks, "Landing: owner force-with-lease — this PR is the review/CI vehicle, do not merge via GitHub button">
```
Expected: PR opens, CI runs lint+build+unit on ubuntu + mac matrix.
- [ ] **Step 6:** `task-done`.

### Task 10: Review + handoff (owner gate)

- [ ] **Step 1: CI green** on the PR (rerun sanctioned only for the known zombie).
- [ ] **Step 2: Final whole-branch review** via superpowers:requesting-code-review (fresh reviewer, most capable model, on a review package `8880101e..HEAD` + plan + audit + ledger rulings; Review Focus lines verbatim for deliberate checking). Findings re-graded by effect; Critical/Important → ONE fix pass with RED→GREEN tests each.
- [ ] **Step 3: Handoff message** — exhaustive Rulings + Deferred minors from the ledger; the exact owner command:

```bash
cd ~/projects/wigolo-fork && git fetch origin sync/upstream-v0.3.6 && git push --force-with-lease=main:$(git rev-parse origin/main) origin sync/upstream-v0.3.6:main
```

plus the follow-on release chain once main moves (`wigolo-fork tag main --base v0.3.6` → `wigolo-maint candidate 0.3.6` → `promote 0.3.6-1` → live verify → FORK.md sync-point line, noni order row, TODO #84 close + week-watch TODO row), and the note that the PR gets closed-with-comment after the force-push, never merged via button.

## Self-review notes (author pass)

- Coverage: every one of the 36 manifest commits is KEEP/ADAPT/DROP/skip-EMPTY with a task; all six audit clusters and all seven critic gaps are assigned (36e8ef54→T3 last pick; consolidation files→T7 Step 5; FORK.md rewrite→T7; router.ts:1437→Global Constraints; #735/#736→T8; #879 double-release→T4 Step 6; packages no-op→T9 Step 1).
- Type consistency: `temporal?: boolean`, `lookupEnrichmentCache(url, {temporal})`, `content_cached/content_cached_at/content_stale`, `FASTEMBED_MAX_BATCH`, `ARXIV_MIN_INTERVAL_MS`, `rerankApiFormat`, `searchDisabledEngines` — used identically across manifest table, tasks and Review Focus.
- Proportion: bodies are omitted everywhere the pick itself carries the code; code blocks appear only for the two lines the audit pins verbatim (thin_pool expression, playwright launch) and test commands.
