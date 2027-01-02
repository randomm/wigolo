import { copyScript, mergeScript } from '../bing-script.js';
import { demoteOtherLanguages } from '../language-filter.js';
import { asksForPartialIndex, isPartialIndexRow } from '../partial-index.js';
import { canonicalResultUrl, scriptByUrl } from '../dedup.js';
import {
  buildRankMap,
  reciprocalRankFusion,
  sortByRRFScore,
} from '../rrf.js';
import type {
  EngineOutcomeSummary,
  SearchInput,
  SearchOutput,
  SearchResultItem,
} from '../../types.js';

const RRF_K = 60;

export interface MergeOptions {
  maxResults?: number;
  scriptSources?: Map<string, object>;
  /** fork: the caller's query and language, to keep pages in another language
   * that only the sidecar found below the rest. */
  queries?: string | readonly string[];
  language?: string;
  /** fork: the caller's engine and domain filters: articles they ask for keep
   * their rank. */
  asked?: Pick<SearchInput, 'search_engines' | 'include_domains'>;
  /** fork: canonical keys of first-list rows that go below the rest unless the
   * second list has them too. */
  weakKeys?: ReadonlySet<string>;
}

export interface MergeOutcome {
  results: SearchResultItem[];
  engines_used: string[];
  engine_outcomes?: EngineOutcomeSummary[];
}

function preferred(
  existing: SearchResultItem,
  candidate: SearchResultItem,
): SearchResultItem {
  const existingHasContent =
    typeof existing.markdown_content === 'string' && existing.markdown_content.length > 0;
  const candidateHasContent =
    typeof candidate.markdown_content === 'string' && candidate.markdown_content.length > 0;
  if (existingHasContent !== candidateHasContent) {
    return existingHasContent ? existing : candidate;
  }
  return candidate.relevance_score > existing.relevance_score ? candidate : existing;
}

function collectKeyedResults(
  source: SearchOutput,
  byKey: Map<string, SearchResultItem>,
): string[] {
  const keys: string[] = [];
  for (const r of source.results) {
    const { key } = canonicalResultUrl(r.url);
    keys.push(key);
    const existing = byKey.get(key);
    const best = existing ? preferred(existing, r) : r;
    const row = copyScript({ ...best }, r);
    if (existing) mergeScript(row, existing);
    byKey.set(key, row);
  }
  return keys;
}

export function mergeResults(
  core: SearchOutput,
  searxng: SearchOutput,
  options: MergeOptions = {},
): MergeOutcome {
  const byKey = new Map<string, SearchResultItem>();
  const coreKeys = collectKeyedResults(core, byKey);
  const searxngKeys = collectKeyedResults(searxng, byKey);

  const restoreScript = scriptByUrl([...byKey.values()], options.scriptSources);

  const lists: Map<string, number>[] = [];
  if (coreKeys.length > 0) lists.push(buildRankMap(coreKeys));
  if (searxngKeys.length > 0) lists.push(buildRankMap(searxngKeys));

  const fused = reciprocalRankFusion(lists, RRF_K);
  const sorted = sortByRRFScore(fused);
  const maxScore = sorted[0]?.[1] ?? 0;

  const ordered: SearchResultItem[] = [];
  for (const [key, score] of sorted) {
    const base = byKey.get(key);
    if (!base) continue;
    ordered.push(restoreScript({
      ...base,
      relevance_score: maxScore > 0 ? score / maxScore : base.relevance_score,
    }));
  }

  // fork: articles that only core's encyclopedia engine found fill the places
  // the sidecar's web pages leave free; rank fusion alone would alternate them.
  const inSidecar = new Set(searxngKeys);
  const articles = new Set(
    core.results.filter(isPartialIndexRow).map((r) => canonicalResultUrl(r.url).key).filter((key) => !inSidecar.has(key)),
  );
  const isArticle = (r: SearchResultItem): boolean => articles.has(canonicalResultUrl(r.url).key);
  const pages = ordered.filter((r) => !isArticle(r));
  const askedFor = asksForPartialIndex(
    { ...options.asked, query: [options.queries ?? []].flat() }, ordered.filter(isArticle).map((r) => r.url), 'some');
  if (!askedFor && pages.length > 0 && pages.length < ordered.length) {
    const lowest = Math.min(...pages.map((r) => r.relevance_score));
    const below = ordered.filter(isArticle).map((r) => copyScript({ ...r, relevance_score: Math.min(r.relevance_score, lowest) }, r));
    ordered.splice(0, ordered.length, ...pages, ...below);
  }

  const cap =
    typeof options.maxResults === 'number' && options.maxResults >= 0
      ? options.maxResults
      : ordered.length;
  const fromCore = new Set(coreKeys);
  const ranked = demoteOtherLanguages(
    options.queries ?? [],
    ordered,
    options.language,
    (r) => options.queries !== undefined && !fromCore.has(canonicalResultUrl(r.url).key),
  );
  const isWeak = (r: SearchResultItem): boolean => {
    const { key } = canonicalResultUrl(r.url);
    return options.weakKeys?.has(key) === true && !inSidecar.has(key);
  };
  const results = (options.weakKeys?.size
    ? [...ranked.filter((r) => !isWeak(r)), ...ranked.filter(isWeak)]
    : ranked
  ).slice(0, cap);

  const enginesSet = new Set<string>([
    ...core.engines_used,
    ...searxng.engines_used,
  ]);

  const merged: MergeOutcome = {
    results,
    engines_used: [...enginesSet],
  };

  if (core.engine_outcomes || searxng.engine_outcomes) {
    merged.engine_outcomes = [
      ...(core.engine_outcomes ?? []),
      ...(searxng.engine_outcomes ?? []),
    ];
  }

  return merged;
}
