import { createLogger } from '../logger.js';
import { deduplicateResults, type MergedSearchResult } from '../search/dedup.js';
import { getExtractProvider } from '../providers/extract-provider.js';
import { cacheContent } from '../cache/store.js';
import { rerankResults } from '../search/rerank.js';
import { rankAgentSearchResults } from './rank.js';
import { getConfig } from '../config.js';
import { lookupEnrichmentCache } from '../search/enrich-cache.js';
import { hasTemporalIntent } from '../search/core/recency-boost.js';
import { PACE_WAIT_MS } from '../search/core/engine-base.js';
import { guardFetchUrl } from '../watch/ssrf.js';
import type { AgentPlan } from './planner.js';
import type { AgentSource, AgentStep, SearchEngine, RawSearchResult, RawFetchResult } from '../types.js';
import type { SmartRouter } from '../fetch/router.js';
import { throwIfStageError } from '../fetch/error-describe.js';
import { detectBlockedPage } from '../fetch/blocked-page.js'; // fork: reject bot-block bodies

const log = createLogger('agent');

const FETCH_TIMEOUT_MS = 15000;
const DEFAULT_RELEVANCE_THRESHOLD = 0.1;
// Same body cap the fresh path extracts to; a served body is cut to it too.
const PAGE_CHAR_CAP = 30000;

export interface AgentSourceLike {
  url: string;
  title: string;
  body?: string;
  snippet?: string;
}

export interface ScoreFilterOptions {
  threshold: number;
}

export interface ExcludedSource<T extends AgentSourceLike = AgentSourceLike> {
  source: T;
  score: number;
  excluded_reason: string;
}

export function agentSourcesToSearchResults(sources: AgentSourceLike[]): MergedSearchResult[] {
  return sources.map((s) => ({
    title: s.title,
    url: s.url,
    snippet: s.snippet ?? s.body ?? '',
    relevance_score: 0,
    engines: ['agent'],
  }));
}

function tokenize(text: string): string[] {
  return text
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, ' ')
    .split(/\s+/)
    .filter((t) => t.length > 2);
}

function tokenOverlapScore(query: string, source: AgentSourceLike): number {
  const qTokens = new Set(tokenize(query));
  if (qTokens.size === 0) return 0;
  const docText = `${source.title} ${source.body ?? ''} ${source.snippet ?? ''}`;
  const dTokens = tokenize(docText);
  if (dTokens.length === 0) return 0;
  let hits = 0;
  for (const t of dTokens) {
    if (qTokens.has(t)) hits++;
  }
  // Recall over query tokens: how many distinct query tokens appear in doc.
  const distinctHits = new Set(dTokens.filter((t) => qTokens.has(t))).size;
  const recall = distinctHits / qTokens.size;
  // Bias toward recall; light precision component prevents trivial 1.0.
  const precision = hits / dTokens.length;
  return Math.min(1, recall * 0.85 + precision * 0.15);
}

export async function scoreAndFilterSources<T extends AgentSourceLike>(
  prompt: string,
  sources: T[],
  opts: ScoreFilterOptions,
): Promise<{ kept: T[]; excluded: ExcludedSource<T>[] }> {
  if (sources.length === 0) return { kept: [], excluded: [] };

  const cfg = getConfig();
  const useReranker = cfg.reranker !== 'none';
  const scoreByUrl = new Map<string, number>();

  if (useReranker) {
    try {
      const merged = agentSourcesToSearchResults(sources);
      const ranked = await rerankResults(prompt, merged, { skip: false });
      for (const r of ranked) {
        scoreByUrl.set(r.url, r.relevance_score);
      }
    } catch (err) {
      log.warn('agent reranker failed, falling back to token overlap', {
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  const kept: T[] = [];
  const excluded: ExcludedSource<T>[] = [];

  for (const source of sources) {
    let score = scoreByUrl.get(source.url);
    if (score === undefined) {
      // rerank dropped this URL via its internal threshold, OR rerank threw and we're
      // in the catch path — fall back to lightweight token-overlap so the source is
      // still scored.
      score = tokenOverlapScore(prompt, source);
    }
    if (score < opts.threshold) {
      excluded.push({
        source,
        score,
        excluded_reason: `below_threshold(${opts.threshold})`,
      });
    } else {
      kept.push(source);
    }
  }

  return { kept, excluded };
}

export interface ExecutionBudget {
  maxPages: number;
  deadlineMs: number;
}

export interface ExecutionResult {
  sources: AgentSource[];
  steps: AgentStep[];
}

type AgentStepCallback = (step: AgentStep) => void | Promise<void>;

export interface AgentFetchOptions {
  /** Skip the enrichment cache read and fetch every page live. */
  forceRefresh?: boolean;
  /** A JSON schema was requested: a cached row without raw HTML is not enough. */
  schemaRequested?: boolean;
}

export async function executeAgentPlan(
  plan: AgentPlan,
  engines: SearchEngine[],
  router: SmartRouter,
  budget: ExecutionBudget,
  prompt = '',
  onStep?: AgentStepCallback,
  fetchOptions: AgentFetchOptions = {},
): Promise<ExecutionResult> {
  const steps: AgentStep[] = [];
  const allUrls = new Set<string>();

  try {
    // Phase 1: Seed allUrls with explicit URLs first so they get top priority
    // when budget.maxPages truncates the merged set.
    for (const url of plan.urls) {
      allUrls.add(url);
    }

    // Phase 2: Execute search queries
    if (plan.searches.length > 0) {
      const searchStart = Date.now();
      const searchResults = await executeSearches(plan.searches, engines, budget.deadlineMs, prompt);

      const searchStep: AgentStep = {
        action: 'search',
        detail: `Searched ${plan.searches.length} queries, found ${searchResults.length} results`,
        time_ms: Date.now() - searchStart,
      };
      steps.push(searchStep);
      await onStep?.(searchStep);

      for (const result of searchResults) {
        allUrls.add(result.url);
      }
    }

    if (allUrls.size === 0) {
      return { sources: [], steps };
    }

    // Phase 3: Fetch pages within budget
    const urlsToFetch = [...allUrls].slice(0, budget.maxPages);
    const fetchStart = Date.now();
    // Same temporal tier research uses: temporal intent in the prompt or any planned search.
    const sources = await fetchPages(urlsToFetch, router, budget, {
      temporal: hasTemporalIntent(prompt) || plan.searches.some((q) => hasTemporalIntent(q)),
      forceRefresh: fetchOptions.forceRefresh ?? false,
      schemaRequested: fetchOptions.schemaRequested ?? false,
    });

    const fetchStep: AgentStep = {
      action: 'fetch',
      detail: `Fetched ${sources.filter((s) => s.fetched).length}/${urlsToFetch.length} pages`,
      time_ms: Date.now() - fetchStart,
    };
    steps.push(fetchStep);
    await onStep?.(fetchStep);

    // Phase 4: Post-fetch relevance scoring
    // Only filter when a real reranker is configured; the token-overlap
    // fallback is too noisy to drop sources from on its own.
    const trimmedPrompt = prompt.trim();
    const cfg = getConfig();
    if (trimmedPrompt.length > 0 && cfg.reranker === 'none') {
      log.debug(
        'agent post-fetch relevance filter disabled (reranker=none); relying on pre-fetch filter only',
      );
    }
    if (trimmedPrompt.length > 0 && cfg.reranker !== 'none') {
      const fetched = sources.filter((s) => s.fetched && s.markdown_content.length > 0);
      const candidates: AgentSourceLike[] = fetched.map((s) => ({
        url: s.url,
        title: s.title,
        body: s.markdown_content,
      }));
      const { kept, excluded } = await scoreAndFilterSources(
        trimmedPrompt,
        candidates,
        { threshold: DEFAULT_RELEVANCE_THRESHOLD },
      );

      if (excluded.length > 0) {
        log.info('agent post-fetch relevance filter excluded sources', {
          excluded_count: excluded.length,
          kept_count: kept.length,
          excluded: excluded.map((e) => ({
            url: e.source.url,
            score: Number(e.score.toFixed(4)),
            excluded_reason: e.excluded_reason,
          })),
        });
      }

      const keptUrls = new Set(kept.map((k) => k.url));
      // Preserve unfetched sources (they were never candidates) plus kept fetched.
      const filteredSources = sources.filter(
        (s) => !s.fetched || s.markdown_content.length === 0 || keptUrls.has(s.url),
      );
      return { sources: filteredSources, steps };
    }

    return { sources, steps };
  } catch (err) {
    log.error('execution failed', {
      error: err instanceof Error ? err.message : String(err),
    });
    return { sources: [], steps };
  }
}

async function executeSearches(
  queries: string[],
  engines: SearchEngine[],
  deadlineMs: number,
  rankPrompt = '',
): Promise<Array<{ url: string; title: string; snippet: string; relevance_score: number }>> {
  const allRaw: RawSearchResult[] = [];

  const searchPromises = engines.flatMap((engine) =>
    queries.map(async (query) => {
      if (Date.now() >= deadlineMs) return;

      try {
        // fork: deadlineAt skips a paced search with no slot soon, so it cannot use up the time meant for reading pages.
        const results = await engine.search(query, { maxResults: 10, deadlineAt: Math.min(deadlineMs, Date.now() + PACE_WAIT_MS) });
        for (const r of results) {
          allRaw.push(r);
        }
      } catch (err) {
        log.warn('agent search query failed', {
          engine: engine.name,
          query,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }),
  );

  await Promise.allSettled(searchPromises);

  const merged = deduplicateResults(allRaw);
  // Apply brand-collision rank (sub-ticket 2.7) so URLs are inserted into
  // the executor's fetch queue in domain-quality + lexical-alignment order.
  // The query used is the joined plan queries — the actual agent prompt is
  // re-applied post-fetch via scoreAndFilterSources / rerankResults.
  const rankQuery = rankPrompt.trim().length > 0 ? rankPrompt : queries.join(' ');
  const ranked = rankAgentSearchResults(rankQuery, merged);
  return ranked.map((m) => ({
    url: m.url,
    title: m.title,
    snippet: m.snippet,
    relevance_score: m.relevance_score,
  }));
}

interface FetchPagesOptions {
  temporal: boolean;
  forceRefresh: boolean;
  schemaRequested: boolean;
}

// fork: the timer aborts the request, so a timed-out fetch stops rather than
// running on behind Promise.race; a late rejection has no listener to fall to.
async function fetchWithTimeout(
  router: SmartRouter,
  url: string,
  timeoutMs: number,
): Promise<RawFetchResult> {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const timedOut = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        // Reject before aborting: the abort rejects the fetch synchronously, and
        // the race must settle on the timeout, not on the abort.
        reject(new Error('fetch timeout'));
        controller.abort();
      }, timeoutMs);
    });
    const fetched = router.fetch(url, { renderJs: 'auto', signal: controller.signal, waitForHost: true });
    // The timer may win the race; the aborted fetch then rejects with no awaiter.
    fetched.catch(() => {});
    return await Promise.race([fetched, timedOut]);
  } finally {
    clearTimeout(timer);
  }
}

async function fetchPages(
  urls: string[],
  router: SmartRouter,
  budget: ExecutionBudget,
  opts: FetchPagesOptions,
): Promise<AgentSource[]> {
  const fetchPromises = urls.map(async (url): Promise<AgentSource> => {
    // fork: the router does not check the literal URL, so the SSRF guard runs
    // here, before any cache read or network request.
    const ssrf = guardFetchUrl(url, 'url', { allowPrivate: getConfig().fetchAllowPrivate });
    if (!ssrf.ok) {
      return {
        url,
        title: '',
        markdown_content: '',
        fetched: false,
        fetch_error: ssrf.reason,
      };
    }

    if (Date.now() >= budget.deadlineMs) {
      return {
        url,
        title: '',
        markdown_content: '',
        fetched: false,
        fetch_error: 'budget exceeded',
      };
    }

    // fork: enrichment cache read, as research does. A row without raw HTML is
    // not served when a schema needs it; that page is fetched live instead.
    if (!opts.forceRefresh) {
      const hit = lookupEnrichmentCache(url, { temporal: opts.temporal });
      if (hit && (!opts.schemaRequested || hit.rawHtml)) {
        return {
          url,
          title: hit.title ?? '',
          // Cut exactly as the extractor does (extraction/pipeline.ts), no marker.
          markdown_content: hit.markdown.slice(0, PAGE_CHAR_CAP),
          ...(hit.rawHtml ? { rawHtml: hit.rawHtml } : {}),
          fetched: true,
          content_cached: true,
          content_cached_at: hit.cachedAt,
          ...(hit.stale ? { content_stale: true } : {}),
        };
      }
    }

    try {
      const timeRemaining = budget.deadlineMs - Date.now();
      const fetchTimeout = Math.min(FETCH_TIMEOUT_MS, Math.max(timeRemaining, 1000));

      const raw = await fetchWithTimeout(router, url, fetchTimeout);
      throwIfStageError(raw); // fork
      // fork: use the existing fetch-failure path for a bot-block body.
      const blocked = detectBlockedPage(raw.statusCode, raw.html, raw.headers, {
        statusUnknown: raw.statusUnknown,
      });
      if (blocked) throw new Error(`blocked page: ${blocked.reason}`);

      const extractor = await getExtractProvider();
      const extraction = await extractor.extract(raw.html, raw.finalUrl, {
        maxChars: PAGE_CHAR_CAP,
        contentType: raw.contentType,
      });

      try {
        // fork: a body clipped at the cap is cached as truncated, so a later
        // enrichment read never serves it as a complete page.
        cacheContent(
          raw,
          extraction,
          extraction.markdown.length >= PAGE_CHAR_CAP ? { enrichTruncated: true } : undefined,
        );
      } catch (err) {
        log.debug('failed to cache agent source', { url, error: String(err) });
      }

      return {
        url,
        title: extraction.title,
        markdown_content: extraction.markdown,
        // Carry raw HTML so schema extraction can read real table/definition/
        // microdata structures the markdown flattens away.
        rawHtml: raw.html,
        fetched: true,
      };
    } catch (err) {
      log.debug('agent fetch failed', {
        url,
        error: err instanceof Error ? err.message : String(err),
      });
      return {
        url,
        title: '',
        markdown_content: '',
        fetched: false,
        fetch_error: err instanceof Error ? err.message : String(err),
      };
    }
  });

  return Promise.all(fetchPromises);
}
