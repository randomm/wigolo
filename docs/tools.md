# Tools

wigolo exposes ten tools. They're the same tools everywhere — MCP (stdio or HTTP), [REST](./rest-api.md), [SDKs](./sdks.md), and the [one-shot CLI](./cli.md) — with identical parameter names on the wire.

**Cache first.** Every fetched, crawled, or searched page lands in the local knowledge cache. The `cache` tool answers from disk instantly and free — check it before going to the network, and expect repeat questions in a session to get cheaper as the cache warms.

Common knobs shared by most tools: `max_tokens_out` (token-budget cap on total output, cl100k-base counting), `include_full_markdown` (`true` returns full page bodies; `fetch` and `crawl` default to `true`, `find_similar`, `research` and `agent` return evidence excerpts unless it is set, and on `search` it also reads the result pages), `citation_format` (`numbered` inline `[N]` markers, `json` for a `citations[]` array, or `anthropic_tags`), and `force_refresh` (skip all caches, go to the network).

---

## search

The default search runs query variants in parallel and ranks results by engine rank and how well the title, snippet and URL match the query. A search returns title, URL and snippet for each result and does not open the result pages. Set `read: N` to read the top N pages (at most 3) as well and get scored evidence excerpts with citations.

### Breaking

Search no longer downloads or loads the ML reranker at default depth, even when you ask to read pages. Set `search_depth: "deep"` to opt in. Add `read: 0` to rerank results without opening pages.

Supplying `agent_context.text` or `agent_context.intent` loads a separate embedding model to rank fresh results at any depth with context ranking (`balanced` by default or `deep`). `fast` and `ultra-fast` skip context ranking.

The response reports the result ordering in `ranking_path`. A value of `ml` means the ML reranker scored results. A value of `standard` means no ML reranker scores were applied, including when the reranker was unavailable. A value of `cache` means no fresh ranking ran.

### Parameters

For queries written entirely in Latin script, fresh searches hide results supplied only by Bing when most letters in the title and snippet use another script. A cached response matches what was stored. It can include pages that a fresh search would hide because the cache does not record which engines supplied each result. Use `force_refresh: true` to search again.

Only fresh standalone searches check pages found solely through an automatic rewrite against your original query. An automatic expansion and the same list of queries supplied explicitly can share a cache entry. The cache stores the full ranked set without recording which query found each URL. Repeating the check could hide pages your own queries returned, so a cache hit can include pages omitted from the fresh response.

| Param | Type | Notes |
| --- | --- | --- |
| `objective` | string | Optional. Describe what you need in one sentence to guide ranking. For example, with `query: "jaguar"`, use `objective: "Find rainforest habitat and diet."` The engines receive only the keywords. It reorders only the results `max_results` keeps by keyword order; `read: N` opens the top N after reordering. |
| `query` | string \| string[] | Array form runs variants in parallel, dedupes and ranks the combined results. |
| `max_results` | number | Default 5, max 20. |
| `read` | number | `0` to `3`; a larger value is refused. Reads the top N result pages and returns `evidence[]` and `citations[]` from their text; a page that fails is not replaced by a lower result. Reading stops at the search deadline; a page among the top N that was not read by then, or failed, carries `fetch_failed`. Results below the top N are not read and carry no marker. `format: "answer"` / `"stream_answer"`, `include_full_markdown: true` and `search_depth: "deep"` read pages unless `read` is `0`, and `read` caps how many. `search_depth: "fast"` and `category: "images"` never read pages. |
| `max_fetches` | number | Without `read`, caps the pages an answer format, `include_full_markdown` or `deep` reads. |
| `include_content` | boolean | Deprecated; removed in the next release. `true` works as `read: 3`, `false` as `read: 0`, and the response carries a `notice` saying so. |
| `category` | enum | `general`, `news`, `code`, `docs`, `papers`, `images`. |
| `search_engines` | string[] | Run only these engines. The only way to run opt-in engines such as `mojeek`, `marginalia` and `mwmbl` ([list](./configuration.md#default-and-opt-in-engines)). A list with no recognized engine name runs the default engines, which never include opt-in ones. |
| `include_domains` / `exclude_domains` | string[] | Domain allow/deny lists. `site:example.com` and `-site:example.com` typed into `query` do the same. Results from other sites are dropped, and an empty set says which site had nothing. |
| `time_range` | enum | `day`/`week`/`month`/`year` — precision filter; undated pages pass through. |
| `from_date` / `to_date` | string | Strict ISO date bounds (pair with a date-aware category). |
| `exact_match` | boolean | Quoted-phrase semantics; non-matching results dropped. |
| `country` / `language` | string | Advisory geographic/language hints. Without `language`, aggregator pages clearly in neither English nor the query's language are listed last. |
| `search_depth` | enum | `ultra-fast` (cache-only, ≤300ms; when a call asks for page text and the cached results have none, it returns them with a `notice`), `fast` (engines only, ≤1s), `balanced` (default, no ML reranker), `deep` (opts into the ML reranker and reads result pages unless `read: 0`). |
| `mode` | enum | `cache`, `default`, `stealth` (full browser for JS-heavy result pages). |
| `format` | enum | `answer` / `stream_answer` request LLM synthesis (falls back to evidence when no LLM). |
| `agent_context` | object | `{ text, recent_urls, intent }` — ranks toward your task, drops already-seen URLs. |
| `include_favicon` / `include_images` | boolean | Per-result favicon URL / aggregated `images[]`. |

Notable response fields:

- `status` — `ok`, `partial` (some engines failed, usable results remain; still a success), `empty` (no results returned and no engine failed, including when filters removed every result) or `failed` (no results, and at least one engine failed). `reason` gives a short code whenever `status` is not `ok`: `no_results` for `empty`; for `partial`, `some_engines_failed`; for `failed`, `off_query` (the engines answered with pages unrelated to the query), else `all_engines_failed` or `some_engines_failed`. A cache-only (`ultra-fast`) miss is `empty` on the default backend; on the hybrid backend a fallback can run, and its failure makes the status `failed`. A `failed` search also carries `next_step` (which engines are blocked, for how long, and what to do instead) and, when an engine gave a time, `retry_after_seconds`. Over MCP it is a normal result, not a tool error, because agent hosts pause a whole server after a few tool errors: read `status`. (The aggregator-only backend, `WIGOLO_SEARCH=searxng`, still answers a search without results with a `no_results` tool error.) Over REST it returns HTTP 502 with the reason code as `error_reason` and `next_step` as `hint` (see [REST API](./rest-api.md#error-shape)). `partial` and `empty` are successful responses on both.
- `results[]` — `title`, `url`, `snippet`, `relevance_score`, and per-result:
  - `evidence_score` — explainable breakdown: `final` plus `components` (`base_rrf`, `context_cosine`, `domain_quality`, `lexical_alignment`, `recency_boost`, `engine_consensus`, `rare_terms`) and a one-line `explanation`.
  - `freshness_signal` — `published_date`, `inferred` flag, `confidence`.
  - `content_cached` / `content_cached_at` / `content_stale` — enrichment content served from the local `url_cache` instead of the network (fork feature), and only when the call reads pages (`read: 1`-`3`, an `answer`/`stream_answer` format, `include_full_markdown: true` or `search_depth: deep`) — a `read: 0`, `fast` or images search consults no content cache. `content_cached_at` is when the page was fetched; `content_stale` marks an evergreen serve past the row's expiry grace. Absent on live fetches. See [configuration](./configuration.md) (`WIGOLO_ENRICH_*`).
- `evidence[]` + `citations[]` (with `read: N`) — quotable excerpts with `citation_id` and `source_span` (exact character range in the source), so an agent can cite verbatim.
- `query_understanding` — classifier view: `intent`, `entities`, `date_hint`, `language`, `is_brand_collision_prone`, considered `rewrites`, `compound_terms`.
- `engines_used`, `engine_telemetry[]` (`name`, `latency_ms`, `result_count`, `outcome`, `dedup_kept`), `engine_warnings`, `engine_pool` — degraded engines are reported, not hidden.
- `total_time_ms`, `response_time_ms`, `search_time_ms`, `fetch_time_ms`.
- On the `hybrid` backend, a merged response carries `fallback_signal` naming why the fallback fired. The ranked off-topic check does not judge hybrid fallback results. An `ok` status can include unrelated pages.

```json
{ "query": ["rust async traits", "rust trait async fn stabilization"],
  "category": "docs", "include_domains": ["doc.rust-lang.org", "blog.rust-lang.org"],
  "max_results": 5 }
```

## fetch

Fetch one URL as clean markdown. Smart tiered routing: plain HTTP first, escalating to the browser engine on real signals (SPA shells, anti-bot challenges) rather than domain guesses. Handles JS-rendered pages, PDFs, and authenticated sessions.

| Param | Type | Notes |
| --- | --- | --- |
| `url` | string | Required. |
| `render_js` | enum | `auto` (default), `always`, `never`. |
| `section` / `section_index` | string / number | Return only the section under a heading. |
| `start_index` | integer | Resume a long page: offset into the markdown (or section) to start from, in UTF-16 units (JavaScript string length; an emoji counts as two). Applies before every budget. Non-negative integer, else `invalid_input`. |
| `include_link_text` | boolean | Also return `link_details`: each link's text (first non-empty, capped at 200 characters) and nearest preceding heading. `links` is unchanged. Default `false`. |
| `max_content_chars` | number | Smart truncation at a paragraph boundary with a marker (preferred over `max_chars` hard slice). |
| `use_auth` | boolean | Use your stored browser session (see [configuration](./configuration.md#fetch-and-browser-engine)). |
| `actions` | array | Sequential browser actions before extraction: `click`, `type`, `wait`, `wait_for`, `scroll`, `screenshot`. Forces browser rendering. |
| `screenshot` | boolean | Capture a screenshot. |
| `headers` | object | Extra request headers. |
| `mode` | enum | `cache` (HTTP-only, stale ok), `default`, `stealth` (full browser render). |

Response: `markdown`, `title`, page metadata, cache status, and content-change info against the cached copy. When the text is clipped or `start_index` is given, it also carries `total_chars` (length of the full markdown or section before windowing) and `next_start_index` (present only while text remains; pass it as the next `start_index`). Concatenating the windows reproduces the full markdown, with the `[... content truncated]` marker removed. `content_hash` is the hash of the full body on every window, so a change between windows is detectable. `include_link_text` adds `link_details`. JSON, source code, YAML, XML and CSV are returned exactly as served, in one code fence; Markdown and plain text are returned exactly as served, without a fence. An error page with next to no text gives the error `http_<status>` with a next step in `hint`; a longer one is returned as a page with its `http_status`. A site that limits requests gives the error `http_429`; its `hint` says how many seconds to wait. A short wait is made for you; calls made during a longer one are answered without asking the site. In `cache` mode, a `warning` marks an old copy of a text file whose line breaks may be damaged. A challenge that doesn't clear is labeled `blocked_by_challenge` — an honest failure, never junk content (see [troubleshooting](./troubleshooting.md#blocked_by_challenge)).

```json
{ "url": "https://nextjs.org/docs/app/building-your-application/caching",
  "section": "Data Cache", "max_content_chars": 4000 }
```

Reading a long page in windows:

```json
{ "url": "https://example.com/long-report", "max_tokens_out": 2000, "start_index": 0 }
```
Then repeat with `start_index` set to the previous response's `next_start_index` until it is absent.

## crawl

Multi-page crawl into the local cache: BFS/DFS link-following, sitemap-driven, `auto` (sitemap first, BFS fallback), or `map` for URL discovery without content. Respects robots.txt by default, rate-limits per domain, dedupes anchor fragments, and revalidates with ETags. Crawled pages power later `cache` and `find_similar` calls.

| Param | Type | Notes |
| --- | --- | --- |
| `url` | string | Seed URL. Required. |
| `strategy` | enum | `bfs` (default behavior), `dfs`, `sitemap`, `map` (URLs only — fast), `auto` (sitemap when available, otherwise BFS). |
| `max_depth` | number | Default 2. |
| `max_pages` | number | Default 20. |
| `include_patterns` / `exclude_patterns` | string[] | URL regex allow/deny. |
| `extract_links` | boolean | Return the graph of links between pages. |
| `use_auth` | boolean | Crawl with your stored session. |

Response: `pages[]` with per-page markdown and metadata (`map` returns `urls[]` instead), totals, and skipped/error accounting. `failed` counts the pages that could not be fetched, and `failed_pages[]` gives the `url`, `error` and `http_status` of the first 50. A crawl waits out a short pause when the site limits requests; after a longer one, or after three refused pages in a row, it stops asking that host and lists the pages it still had to read there, up to `max_pages`. Budgets are sized for research-grade volumes — this is a docs-indexing tool, not a bulk harvester.

```json
{ "url": "https://docs.astro.build", "strategy": "sitemap",
  "include_patterns": ["/en/guides/"], "max_pages": 40 }
```

## cache

Query the persistent local knowledge cache — every page wigolo has already seen. Instant and free; check it before any network call.

| Param | Type | Notes |
| --- | --- | --- |
| `query` | string | Full-text search over cached content. |
| `mode` | enum | `fts` (default, keyword BM25) or `hybrid` (adds semantic vector search, fused by reciprocal-rank fusion). |
| `url_pattern` | string | Glob filter, e.g. `"*example.com*"`. |
| `since` | string | ISO date floor. |
| `stats` | boolean | Totals: URL count, size, date range. |
| `clear` | boolean | Delete matching entries (requires at least one filter). |
| `check_changes` | boolean | Re-fetch matching URLs and report changed/unchanged with diff summaries. |
| `limit` | number | Default 5. |

```json
{ "query": "connection pool exhaustion", "mode": "hybrid", "limit": 10 }
```

## extract

Structured data out of any page (or raw HTML you pass in) — no LLM required for any mode.

| Mode | What you get |
| --- | --- |
| `structured` | Everything at once: tables, definition lists, key-value pairs, JSON-LD, microdata, chart hints. |
| `schema` | You provide a JSON Schema; field names are matched against the page via CSS classes, ARIA labels, microdata, and JSON-LD. With an LLM configured, LLM-sourced fields are verified against the source — hallucinated values come back as `null`, never invented. |
| `tables` | All tables as structured rows. |
| `metadata` | Title, description, OpenGraph/meta, canonical, dates. |
| `selector` | CSS-selector extraction (`css_selector` required; `multiple` for all matches). |
| `brand` | Logo, favicon, colors, fonts, social links — with provenance; favicons never promoted to `logo_url`. |

Also: `named_schema` (`Article`, `Recipe`, `Product`, `CodeSnippet`, `Paper`, `EventListing`) for strict heuristic-only extraction into a known shape, and `html` to extract from markup you already have. Set `execution_mode: "stealth"` with a URL to force full browser rendering and bypass the cache and standard router.

```json
{ "url": "https://www.postgresql.org/support/versioning/", "mode": "tables" }
```

## find_similar

Hybrid semantic discovery: given a URL or a concept, fuses the local embedding index, keyword search, and live web search with 3-way reciprocal-rank fusion. Works best after a `crawl` has warmed the cache.

| Param | Type | Notes |
| --- | --- | --- |
| `url` or `concept` | string | Seed page, or a topic description when you have no URL. |
| `mode` | enum | `auto` (default), `cache`, `web-expansion`, `crawl-rank` (1-hop crawl from the seed, embed, cosine-rank). |
| `max_results` | number | Default 10, max 50. |
| `include_cache` / `include_web` | boolean | Toggle the two sides (both default true). |
| `threshold` | number | Hard post-filter on the raw `match_signals.fused_score` — an empty result is correct when nothing qualifies. |
| `include_ranking_debug` | boolean | Per-result `ranking_debug` (`fts5_rank`, `embedding_rank`, `web_rank`, `rrf_score`) to audit ranking disagreement. |

When local signals are weak the response carries a `cold_start` note telling you what to crawl first — surface it rather than treating thin results as final.

```json
{ "url": "https://12factor.net/config", "max_results": 8 }
```

## research

Multi-step research: decomposes your question into sub-queries, searches them in parallel, validates and cross-references sources, and returns a structured brief. Works keyless; a configured LLM (including a local one via `WIGOLO_LOCAL_LLM=auto`) upgrades synthesis quality.

| Param | Type | Notes |
| --- | --- | --- |
| `question` | string | Required. |
| `depth` | enum | `quick` (~15s), `standard` (~40s, default), `comprehensive` (~80s). |
| `max_sources` | number | Override the depth default (max 50). |
| `include_domains` / `exclude_domains` | string[] | Scope the search space. |
| `schema` | object | Optional JSON Schema — structure the report around these fields. |
| `stream` | boolean | Progress notifications per phase (MCP transport only). |

`force_refresh` (common knob) additionally bypasses the source-gathering cache here: normally a source whose page already sits in the local knowledge cache is served from disk rather than refetched, tiered by the question's temporal shape (temporal questions — "latest", versions, news — only accept a row inside `WIGOLO_ENRICH_TEMPORAL_MAX_AGE_MIN`; evergreen questions accept a stale-within-grace row, flagged `content_stale`). Set it when freshness is the point. Sources served from cache carry `content_cached` / `content_cached_at` / (when evergreen-stale) `content_stale`; cite them like fresh ones.

The `brief` response object: `topics`, `highlights`, `key_findings` with index-aligned `key_finding_sources` (per-claim provenance), and `sections` — `overview.cross_references` (claims corroborated by multiple sources), `comparison` (when the question is comparative), and `gaps` (what the sources did not cover — read this before trusting completeness).

```json
{ "question": "How do Deno and Bun differ in Node.js compatibility?", "depth": "standard" }
```

## agent

Autonomous data gathering: plans queries and URLs from a natural-language prompt, executes fetches in parallel within a time budget, optionally extracts structured fields per page, and synthesizes. Every step is logged.

| Param | Type | Notes |
| --- | --- | --- |
| `prompt` | string | What to gather. Required. |
| `urls` | string[] | Seed URLs to include. |
| `schema` | object | JSON Schema — extract matching structured data from each page. |
| `max_pages` | number | Default 10, max 100. |
| `max_time_ms` | number | Default 60000. |
| `stream` | boolean | Per-step progress notifications (MCP transport only). |
| `force_refresh` | boolean | Bypass the source-gathering cache: fetch every page live. |

`force_refresh` works as on `research`: a page already in the local knowledge cache is served from disk unless it is set. Temporal prompts ("latest", versions, news) only accept a row inside `WIGOLO_ENRICH_TEMPORAL_MAX_AGE_MIN`; evergreen prompts accept a stale-within-grace row, flagged `content_stale`. A schema request never takes a cached row without raw HTML; that page is fetched live. Sources served from cache carry `content_cached` / `content_cached_at` / (when evergreen-stale) `content_stale`.

Response: `result` (structured data in schema mode, synthesized text otherwise), `sources` (what was fetched, with per-source status), `steps` (the full plan/execute/synthesize log), and an explicit `warning` when the schema couldn't be honored or fetches failed — partial results are labeled, not disguised.

```json
{ "prompt": "Current LTS support windows for Node.js releases",
  "schema": { "type": "object", "properties": { "version": {"type":"string"}, "lts_until": {"type":"string"} } },
  "max_pages": 6 }
```

## diff

Compare two versions of content using inline markdown, cached URLs, or cached `content_hash` values. Both sides accept `url`, `markdown`, and `content_hash`; precedence is `markdown`, then `content_hash`, then `url`. A hash is the SHA-256 of the full extracted markdown returned by `fetch`.

`old.url` always reads the cache and never fetches. When a router is available, an omitted `new` or a `new.url` equal to `old.url` fetches the new side live **after** reading the old cached body. A different `new.url` uses its cached copy when present and fetches live only on a miss; without a router, a miss remains `cache_miss`.

The cache retains only the latest copy of each page. An unknown hash therefore returns `cache_miss`: a hash of an older version cannot be found. Malformed hashes return `invalid_input`.

| Param | Type | Notes |
| --- | --- | --- |
| `old` | object | Left side: `url`, `markdown`, and/or `content_hash`, with the precedence above. |
| `new` | object | Right side: `url`, `markdown`, and/or `content_hash`; URL resolution follows the live-fetch rules above. |
| `output` | enum | `unified` (git-style patch, default), `hunks` (structured per-section), `summary` (counts only: `added_lines`, `removed_lines`, `modified_lines`, `total_changed_chars`). |
| `granularity` | enum | `line` (default), `word` (token-level — tighter for intra-line edits), `section` (walks H1/H2/H3 boundaries). |

```json
{ "old": { "url": "https://nodejs.org/en/about/previous-releases" },
  "new": { "url": "https://nodejs.org/en/about/previous-releases" },
  "output": "summary" }
```

## watch

Register change-watch jobs on one or many URLs. Execution is lazy: jobs are checked while a `wigolo serve` daemon or an MCP session is active — a one-shot CLI call can register but not schedule.

| Param | Type | Notes |
| --- | --- | --- |
| `action` | enum | `create`, `list`, `check`, `pause`, `resume`, `delete`. Required. |
| `url` / `urls` | string / string[] | Single or batch create (mutually exclusive). |
| `interval_seconds` | number | Required on create; minimum 60. |
| `selector` | string | Scope the diff to a CSS-selected subtree. |
| `notification` | string | `inline` (default — reported on the next check) or a webhook URL. Webhook targets are SSRF-guarded: private and loopback addresses are refused. |
| `job_id` | string | Required for `check`/`pause`/`resume`/`delete`. |

```json
{ "action": "create", "url": "https://go.dev/doc/devel/release",
  "interval_seconds": 3600, "notification": "inline" }
```

[← Docs index](./README.md) · [Next: CLI](./cli.md)
