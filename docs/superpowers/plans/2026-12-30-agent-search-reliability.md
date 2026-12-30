# Agent search reliability — plan

**Goal:** fewer empty and off-target searches for agents, and failures an agent can act on.

**Spec:** the owner-approved list of eight fixes below (goal set 2026-12-30), from four days of
production calls: 22% of searches empty, 12–30% of `site:` results on the requested site,
DuckDuckGo resting for 85% of dispatches, 28 page loads lost to a tokenizer error.

**Architecture:** the agent-facing rules (lift `site:`, explain a failure) live in the shared
`handleSearch` entry so MCP and REST behave the same. Engine pacing stays in the existing
per-engine schedule. Nothing new is stored on disk.

## Constraints

- Tests are offline. No private host names in code, tests, docs or commits.
- README.md is upstream's. Docs go in `docs/`, `CHANGELOG.md` and `FORK.md`.
- REST status codes stay as they are (502 for a failed search); only text fields are added.
- Commit identity and trailers as in earlier fork commits; no force-push.

## Tasks (each: failing test, fix, green, commit)

| # | Change | Files | Pinned by |
|---|---|---|---|
| 1 | No generated suffix queries: `WIGOLO_QUERY_EXPAND_VARIANTS` defaults to 1; a comparison still runs every part | `src/search/multi-query.ts` | `expand-query.test.ts` |
| 2 | Bing off in the SearXNG sidecar (host configuration, not in this repo) | host | live probe |
| 3 | `site:` / `-site:` in the query become `include_domains` / `exclude_domains`; off-site hits are dropped; an empty set says so | `src/search/site-operator.ts` (new), `src/tools/search.ts` | `site-operator.test.ts` |
| 3b | A site-scoped search is asked again without `site:` only when fewer than three pages matched | `src/search/core/orchestrator.ts` | orchestrator tests |
| 4 | Special-token text in a page is counted as plain text | `src/search/tokens.ts` | `tokens` test |
| 5 | DuckDuckGo requests start at least 6 s apart (`WIGOLO_DDG_MIN_INTERVAL_MS`); a request with no slot in time is skipped, not sent | `src/search/core/verticals/general.ts` | pacing test |
| 6 | A failed search names the engines that are resting, for how long, and what to do instead (`next_step`, `retry_after_seconds`; REST `hint`); SearXNG's own blocked engines are reported | `src/search/failure-advice.ts` (new), `src/search/searxng.ts`, hybrid router, REST dispatch | `failure-advice.test.ts` |
| 7 | MCP: a failed search or a dead, blocked or slow page is an answer, not a tool error. Bad input and a missing browser still are | `src/search/status.ts`, `src/server.ts` | `search-status-mapping`, server tests |
| 8 | Over the in-flight cap, a request waits up to 10 s (`WIGOLO_SERVE_QUEUE_WAIT_MS`, queue of 64) before the 429 | `src/daemon/rest/limits.ts`, `router.ts` | `rest-limits`, `rest-router` |

## Review focus

1. `site:` with a path, a bare suffix (`site:gov`), inside quotes, in an array of queries, next to caller `include_domains`.
2. A query that is nothing but `site:`.
3. A client that hangs up while queued must not take a slot or leak one.
4. Pacing must not stall `research`, which sends several queries with no engine deadline.
5. A failed search must never read as "nothing exists".

## Review outcome (2026-12-30)

A blind review reported 21 findings; a second reader confirmed all of them. Fixed with tests:
the DuckDuckGo gap no longer holds up research, agent runs or fan-outs (4 s pacing limit), no longer
overwrites an answer the engine already gave, and no longer keeps the last-resort browser shut;
negated and `www.` site operators; advice for cache-only, off-topic and filtered searches; task 3b.

Left as documented: `WIGOLO_SEARCH=searxng` still answers a search without results with a tool error,
and a thrown extractor fault in `fetch` is still coded `fetch_failed`.
