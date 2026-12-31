// fork: an engine flagged `partialIndex` covers only part of the web, such as an
// encyclopedia. It finds something for nearly any query, so results that only
// such an engine returned are no sign that the web was searched. The mark lives
// beside the row, not on it, so the response keeps its shape.

import type { SearchInput, SearchResultItem } from '../types.js';
import { normaliseEngineList } from '../util/engine-list.js';

const rows = new WeakSet<object>();

export function markPartialIndexRow(row: object): void {
  rows.add(row);
}

export function isPartialIndexRow(row: object): boolean {
  return rows.has(row);
}

function hostOf(url: string): string {
  try {
    return new URL(url).hostname.toLowerCase();
  } catch {
    return '';
  }
}

type AskedFor = Pick<SearchInput, 'query' | 'search_engines' | 'include_domains'>;

/** Whether the caller asked for what these engines cover: by engine name, by a
 * domain filter, or by naming the site. A filter that names other sites too asks
 * for them as well: `domains` says whether one match is enough or all must. */
export function asksForPartialIndex(input: AskedFor, urls: string[], domains: 'some' | 'every'): boolean {
  if (normaliseEngineList(input.search_engines)?.length) return true;
  const hosts = urls.map(hostOf);
  if (input.include_domains?.length) {
    return input.include_domains[domains]((domain) => {
      const d = domain.trim().toLowerCase().replace(/^\./, '');
      return hosts.some((h) => h === d || h.endsWith(`.${d}`));
    });
  }
  const words = new Set([input.query].flat().join(' ').toLowerCase().split(/[^\p{L}\p{N}]+/u));
  // The label before the suffix: `wikipedia` in en.wikipedia.org.
  return hosts.some((h) => words.has(h.split('.').at(-2) ?? ''));
}

/** The same before the engine has answered: engines of this kind are named after
 * the site they cover, so `de.wikipedia.org` names `wikipedia`. */
export function namesPartialIndex(input: AskedFor, engine: string): boolean {
  if (normaliseEngineList(input.search_engines)?.includes(engine)) return true;
  if (input.include_domains?.some((d) => d.trim().toLowerCase().split('.').includes(engine))) return true;
  return new Set([input.query].flat().join(' ').toLowerCase().split(/[^\p{L}\p{N}]+/u)).has(engine);
}

/** Results there are, but only from engines that cover part of the web, and the
 * caller did not ask for those. */
export function onlyPartialIndex(input: SearchInput, results: SearchResultItem[]): boolean {
  return results.length > 0 && results.every(isPartialIndexRow) && !asksForPartialIndex(input, results.map((r) => r.url), 'every');
}
