// fork: Kagi is a paid last step, never a member of the free engine pool.
import type {
  RawSearchResult,
  SearchEngine,
  SearchEngineOptions,
  SearchInput,
  SearchOutput,
  SearchResultItem,
} from '../../types.js';
import { resolveMode } from '../../util/mode.js';
import { normaliseEngineList } from '../../util/engine-list.js';
import { lexicalAlignment } from '../core/lexical-alignment.js';
import {
  asksForPartialIndex,
  isPartialIndexRow,
  onlyPartialIndex,
} from '../partial-index.js';

/** Whether a free row answers the query: most query words are in its title or snippet. */
export function matchesQuery(input: SearchInput, row: SearchResultItem): boolean {
  // fork: an unrequested partial-index row is not evidence of a good web answer.
  if (isPartialIndexRow(row) && !asksForPartialIndex(input, [row.url], 'some')) return false;
  const queries = Array.isArray(input.query) ? input.query : [input.query];
  return queries.some((query) => lexicalAlignment(query, row.title, row.snippet) >= 0.6);
}

// fork: whether the free answer is weak enough to justify one paid request.
export function paidStepReason(input: SearchInput, output: SearchOutput): string | null {
  // fork: cache-only calls must never trigger a paid request.
  if (resolveMode(input.mode) === 'cache' || input.search_depth === 'ultra-fast') return null;
  // fork: Kagi answers with web pages, which are no use to an image search.
  if (input.category === 'images') return null;
  const engines = normaliseEngineList(input.search_engines);
  // fork: an explicit engine list is a hard boundary, except for Kagi itself.
  if (input.search_engines?.length && !engines?.includes('kagi')) return null;
  // fork: naming Kagi always makes the paid step explicit, even for a strong
  // free answer.
  if (engines?.includes('kagi')) return 'asked_for';
  if (output.results.length === 0) return 'no_results';
  if (onlyPartialIndex(input, output.results)) return 'partial_index_only';
  if (input.include_domains?.length && output.results.length < 2) return 'domain_filter_short';

  if (typeof output.fallback_signal !== 'string' || output.fallback_signal.length === 0) return null;
  const wanted = Math.min(3, input.max_results ?? 3);
  const matching = output.results.filter((row) => matchesQuery(input, row)).length;
  return matching < wanted ? 'weak_results' : null;
}

// fork: adapt the orchestrator's fan-out to one paid request.
export function onePaidRequest(engine: SearchEngine, query: string): SearchEngine {
  let sent = false;
  return {
    name: engine.name,
    // fork: the first call wins; all variants and sub-queries after it are a
    // local empty answer, so no additional paid request can be sent.
    async search(_variant: string, options?: SearchEngineOptions): Promise<RawSearchResult[]> {
      if (sent) return [];
      sent = true;
      return engine.search(query, options);
    },
  };
}
