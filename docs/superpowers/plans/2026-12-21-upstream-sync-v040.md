# Upstream v0.4.0 Fast-Forward Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Rebase every surviving fork commit onto upstream **v0.4.0** (`aa73546e`, 2026-12-14) on a new branch, preserving all owner-approved fork features, then land through the normal PR → CI → canary/promote release chain.

**Architecture:** Cut `feature/upstream-sync-v040` from the upstream v0.4.0 tag (fetched by URL, local ref `refs/tmp/v0.4.0`). Replay the 49 in-scope fork commits in original topological order, each with its audited verdict and conflict-resolution note. Four commits are excluded (two upstream PR merges `9bc8e27b`/`c99ebea5`, release commit `9237cfb2`, generated skill-hash commit `2f879cb6`). Verdicts: **26 KEEP_REBASE, 15 KEEP_AS_IS, 8 UPDATE_REWRITE, 0 dropped**. Eight commits are high conflict risk and get explicit resolution instructions below. Post-release upstream main (19 commits) is deliberately excluded.

**Tech Stack:** git cherry-pick replay, vitest, npm workspaces, podman quadlet release chain (`wigolo-fork tag` → `wigolo-maint candidate` → `wigolo-maint promote`).

**Spec:** Upstream v0.4.0 CHANGELOG (`git show refs/tmp/v0.4.0:CHANGELOG.md`) + adjudicated per-commit verdict table at `.superpowers/sdd/upstream-sync-v040/audit-verdicts.json` (produced by workflow wf_3d58b469-a26: 6 auditors × 6 adversarial verifiers; one refutation adjudicated by hand — see Task 7 note).

## Global Constraints

- `git diff refs/tmp/v0.4.0..HEAD -- packages/` must stay **empty** — upstream owns SDK version bumps; our side never edits `packages/`.
- Never modify upstream's credential-guard block in `src/fetch/router.ts`.
- Upstream is fetched **by URL only**; no upstream remote is persisted in the fork repo.
- Branch policy: work on `feature/upstream-sync-v040`, never push `main`, never force-push.
- Tests stay offline (loopback stubs only); no live token-bearing endpoints.
- Conventional Commits, attribution lines per session reminder; `Fixes #N` in PR bodies only.
- Privacy hygiene denylist scan of added lines before any push (counts only, never print terms).
- Production stays on the healthy `0.3.6-3` container until a candidate passes smoke gates.

## Review Focus

1. New upstream roster entry `bing_browser` breaks disable-list goldens / never-zero guard (group A tests).
2. Upstream `read: N` defaults vs the enrichment-cache read gate (`content_cached` only when pages are read) — revalidate wording and behavior.
3. Upstream doctor exit semantics (#751) vs fork engine-policy output merge.
4. Egress-proxy delegation + stealth-driver fail-closed guard vs upstream Chrome fetch path changes (#837/#838).
5. Browser-zombie leak fixes vs upstream browser-pool refactors.
6. DDG lite-GET fallback (`dc59f329`) vs upstream challenge-rest policy (#796) — upstream still lacks the fallback; keep both behaviors.
7. Bing soft-block `thin_pool` gate vs upstream off-topic rewrite (#788/#908).
8. `WIGOLO_RERANK_API_FORMAT=cohere|tei` vs upstream reranker depth changes (#801/#802).

---

### Task 1: Branch + replay low-risk history

**Files:** new branch `feature/upstream-sync-v040`; all files touched by the replayed commits.

- [ ] **Step 1:** `git checkout -b feature/upstream-sync-v040 refs/tmp/v0.4.0`
  Expected: branch at `aa73546e`.
- [ ] **Step 2:** Replay, in this order, the KEEP_AS_IS code/test commits (they have empty upstream diffs on their paths): `c19d5ccb`, `b9ef8b41`, `a720c41f`, `ccf458a3`, `f86f5f6e`, and the historical docs commits `e6e3d991`, `fb0a07d2`, `57070e23`, `f0031002`, `f94d718a`, `32fd33d5`, `47e74386`, `f07ef834` (KEEP_AS_IS after the Task 7 adjudication — its hunk anchors were verified verbatim in v0.4.0). `6c13c177` is deferred to Task 7 (its patch context depends on not-yet-replayed UPDATE_REWRITE commits). `00b2a9dd` is deliberately NOT in this task: it modifies `tests/unit/fetch/browser-pool.zombies.test.ts`, a file created by fork commit `1b1e8e13` in Task 3 — replay it there instead (see Task 3 Step 1).
  Use `git cherry-pick <sha>` per commit; on conflict, resolve per the verdict rationale in the audit artifact, keeping upstream v0.4.0 behavior and re-applying only the fork delta.
  Expected: each pick succeeds or is resolved with fork delta intact; `git log --oneline` shows the new commits on top of `aa73546e`.
- [ ] **Step 3:** `npx vitest run tests/unit/search tests/unit/fetch --maxWorkers 4`
  Expected: all selected files pass (some fork test goldens are updated in later tasks; if a failure names a file owned by a later task, note it and continue — final gate is Task 8).

### Task 2: Replay engine-disable-policy group (12 commits)

**Commits (in order):** `8e6563db`, `ca25095f`, `4ac740b2`, `11f542ca`, `dcfa3d81`, `2990f396`, `c19d5ccb` (already replayed in Task 1 — skip if present), `8d00e6f5`, `ac9cfdd6`, `b8ff1161`, `72e1125c`, `ff2cbe7c`.

- [ ] **Step 1:** Cherry-pick each in order; where `src/search/core/verticals/general.ts` conflicts, keep upstream's `createBrowserLane`/`bing_browser` roster and re-apply the fork's disable filtering on top of the merged roster (built-in + plugin + browser lane).
- [ ] **Step 2:** For `8d00e6f5` (`src/cli/doctor.ts`, HIGH risk): merge `getEnginePolicy`/`formatEnginePolicyLines` and the output block into upstream's rewritten doctor; preserve upstream #751 warning/degraded/exit-code semantics and #1025 browser-rest checks. Do not replay the old file wholesale.
- [ ] **Step 3:** Update fork test goldens for the seven-entry roster (incl. `bing_browser`): `tests/unit/search/engine-disable.test.ts`, `engine-disable-verticals.test.ts`, `engine-disable-plugins.test.ts`; keep optIn/mwmbl semantics (#740/#800), never restore `probeOnly`.
- [ ] **Step 4:** `npx vitest run tests/unit/search/engine-disable.test.ts tests/unit/search/engine-disable-verticals.test.ts tests/unit/search/engine-disable-plugins.test.ts tests/unit/search/engine-policy.test.ts`
  Expected: 4/4 files pass; never-zero guard intact with `bing_browser` in the allow-list.

### Task 3: Replay fetch/egress/browser group (8 commits)

**Commits:** `2142b08a`, `8439f29f`, `4bf64bc1`, `1b1e8e13`, `3f3c5ddb`, then `00b2a9dd`, plus the already-replayed `ccf458a3`, `f86f5f6e` (skip if present).

- [ ] **Step 1:** Cherry-pick in order, with `00b2a9dd` last: it modifies `tests/unit/fetch/browser-pool.zombies.test.ts`, which only exists after `1b1e8e13` creates it (ordering ruling, ledgered). HIGH risk on `2142b08a`/`8439f29f` (egress delegation) and `1b1e8e13` (browser-zombie leaks): where upstream refactored the same files, port the fork's shared bounded `ProxyAgent`, per-hop routing, refusal classification and WebRTC hardening onto the new code; retain the disconnected-browser handler, activeCount/waitQueue draining, newPage slot cleanup and `/proc` boot orphan kill.
- [ ] **Step 2:** For `3f3c5ddb`: retain the fail-closed guard rejecting patchright/auto stealth drivers under delegated egress; cross-check against upstream #837/#838 Chrome-path changes so the guard still matches the new channel logic.
- [ ] **Step 3:** `npx vitest run tests/unit/fetch --maxWorkers 4`
  Expected: all fetch unit files pass, including the zombieRegression suite.

### Task 4: Replay ONNX/rerank group (3 commits)

**Commits:** `909bbaceb`, `3d30324a`, `e834f30b`.

- [ ] **Step 1:** Cherry-pick in order; keep the fastembed batch cap of 8, `WIGOLO_ONNX_THREADS` session wrapper, and `WIGOLO_RERANK_API_FORMAT=cohere|tei` handling. Where upstream reranker code moved under the new depth model (#801/#802), re-apply the fork hooks to the current call sites.
- [ ] **Step 2:** `npx vitest run tests/unit --maxWorkers 4 -t "onnx|rerank|embed"`
  Expected: matching tests pass.

### Task 5: Replay vertical/engine-fix group (7 commits)

**Commits (in order):** `3c44d917`, `43e46a02`, `b9ef8b41` (done in Task 1), `a720c41f` (done), `a1a8e712`, `dc59f329`, `fd4d6410`.

- [ ] **Step 1:** `3c44d917` (HIGH): re-apply the `thin_pool` zero-lexical degraded-pool gate in `core-provider.ts` on top of upstream's rewritten off-topic logic (#788/#908); keep upstream's stricter checks intact.
- [ ] **Step 2:** `43e46a02` + `a1a8e712`: keep arXiv https URL, descriptive UA and the 3 s arXiv registration; adapt the pacing test to upstream #819 wait-for-slot semantics (generic pacing does not replace the arXiv-specific registration).
- [ ] **Step 3:** `dc59f329` then `fd4d6410` (dependency order matters): keep the DDG challenged-form-POST → one plain lite GET fallback and the server-error-vs-challenge classification. Upstream #796 rests the engine on challenge but still throws immediately on 202 with no fallback — both behaviors must coexist.
- [ ] **Step 4:** `npx vitest run tests/unit/search --maxWorkers 4`
  Expected: all search unit files pass.

### Task 6: Replay enrichment cache-read group (2 commits)

**Commits:** `1dbe4dbe` (HIGH), `3d39b1e8`.

- [ ] **Step 1:** Cherry-pick onto upstream's refactored `searchReadOptions`/`readOptions` and objective-read path; preserve intent-keyed two-tier `url_cache` serving (temporal freshness, evergreen stale grace, provenance flags, `force_refresh`, truncated-row guards) — owner decision 2026-11-30-enrichment-cache-approach.
- [ ] **Step 2:** Revalidate the read gate against v0.4.0 defaults: `content_cached*` is served only when the call reads pages (`read: 1`–3, answer/stream formats, `include_full_markdown`, `deep`); `read: 0`/`fast`/images consult no content cache. Update code and `docs/tools.md`/`docs/configuration.md` wording if the upstream refactor changed the gate shape.
- [ ] **Step 3:** `npx vitest run tests/unit --maxWorkers 4 -t "enrich|cache"`
  Expected: enrichment/cache tests pass; cache-served research sources prefer the stored row title (`3d39b1e8`).

### Task 7: Rewrite docs/chore commits (9 UPDATE_REWRITE)

**Commits (9):** `c63b003b`, `1ba2c714`, `c5d99dd6`, `98c13a85`, `0a1c8d18`, `1d6bf1a2` (HIGH), `1140833145`, `51bdc397`, `6c13c177` (deferred from Task 1 — verdict corrected KEEP_AS_IS → UPDATE_REWRITE).

- [ ] **Step 1:** Do not cherry-pick these verbatim. Write fresh commits: retarget `.pi` workflows to this repo (or omit unused ones); replace the v0.3.6 replay manifest with a v0.4.0 sync record; update TEI rerank and operator-knob docs for the v0.4.0 reranker depth model; rewrite the divergence register and sync metadata for the v0.4.0 base; place fork changelog bullets under Unreleased.
- [ ] **Step 2:** `1d6bf1a2` (`// fork:` marker rename, HIGH): apply the marker rename onto v0.4.0's refactored files (notably `page-read.ts`) or drop the rename if the markers no longer exist upstream; scrub host references from sync docs.
- [ ] **Step 3:** Adjudication record: the adversarial verifier refuted UPDATE_REWRITE for `f07ef834`; main-session check confirmed all hunk anchors (`freshness_signal`, `stream` param, `brief` object) exist verbatim in v0.4.0 `docs/tools.md` and upstream only edits the hybrid `fallback_signal` line nearby. **Verdict corrected to KEEP_AS_IS** — it is replayed in Task 1, not rewritten here.
- [ ] **Step 4:** Update FORK.md divergence register for v0.4.0; `git diff refs/tmp/v0.4.0..HEAD -- packages/` must be empty.
  Expected: empty packages diff; docs commit list matches the rewrite set (f07ef834 excluded).

### Task 8: Final gates

- [ ] **Step 1:** `npm run lint` (or repo lint script) — Expected: 0 errors.
- [ ] **Step 2:** Full unit suite `npx vitest run --maxWorkers 4` — Expected: all files pass; any pre-existing flake gets its own ticket (see issue #34 pattern), not a silently ignored failure.
- [ ] **Step 3:** Clean-machine check: fresh `npm ci` + build in a temp worktree — Expected: build exit 0.
- [ ] **Step 4:** Hygiene denylist scan of added lines vs `origin/main` novelty baseline — Expected: 0 novel matches (counts only).
- [ ] **Step 5:** Commit everything with Conventional Commits + attribution; push `feature/upstream-sync-v040`; open PR against `main`.

### Task 9: Release chain (after PR merges)

- [ ] **Step 1:** After merge to `main` and green main-push CI: `wigolo-fork tag origin/main --base v0.4.0` → `wigolo-maint candidate` → smoke gates → `wigolo-maint promote <tag>`.
- [ ] **Step 2:** Verify production `/health` and a live search through the production container; watch container health for the standard window.
- [ ] **Step 3:** Close sync TODOs with evidence; update `docs/order.md`/noni order if the sync was tracked there.

## Replay manifest (verdicts)

Full rationales and affected-file lists: `.superpowers/sdd/upstream-sync-v040/audit-verdicts.json` (regenerate by re-running workflow `v0.4.0-sync-audit` if lost). Summary:

| Verdict | Count | Commits |
|---|---|---|
| KEEP_REBASE | 26 | A: 8e6563db, ca25095f, 4ac740b2, 11f542ca, dcfa3d81, 2990f396, 8d00e6f5, ac9cfdd6, b8ff1161, 72e1125c, ff2cbe7c · B: 2142b08a, 8439f29f, 4bf64bc1, 1b1e8e13, 3f3c5ddb · C: 909bbaceb, 3d30324a, e834f30b · D: 3c44d917, 43e46a02, a1a8e712, dc59f329, fd4d6410 · E: 1dbe4dbe, 3d39b1e8 |
| KEEP_AS_IS | 14 | Code/tests: c19d5ccb, ccf458a3, f86f5f6e, 00b2a9dd, b9ef8b41, a720c41f · Docs/chore: e6e3d991, fb0a07d2, 57070e23, f0031002, f94d718a, 32fd33d5, 47e74386, f07ef834 (after adjudication) |
| UPDATE_REWRITE | 9 | c63b003b, 1ba2c714, c5d99dd6, 98c13a85, 0a1c8d18, 1d6bf1a2, 1140833145, 51bdc397, 6c13c177 (deferred from Task 1) |
| DROP_* | 0 | — |

High conflict risk (explicit resolution required): `1dbe4dbe`, `2142b08a`, `8439f29f`, `1b1e8e13`, `8d00e6f5`, `ac9cfdd6`, `1d6bf1a2`, `3c44d917`.
