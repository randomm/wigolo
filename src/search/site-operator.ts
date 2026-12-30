// fork: agents type `site:example.com` into the query. Engines honour it
// unevenly (most fallback engines ignore it), and nothing checked the results
// against it. Lifted into include_domains / exclude_domains it gets the hard
// domain filter every backend already applies.

import type { SearchInput } from '../types.js';

export interface SiteOperators {
  /** The query without its site operators. */
  query: string;
  include: string[];
  exclude: string[];
  /** `host/path` of each included site, when every one of them named a path. */
  paths: string[];
}

// Stands in for a removed operator while the OR group around it is folded.
const MARK = '\u0000';
const OPERATOR_RE = /(^|[\s(|])(-?)site:([^\s()|"]+)/gi;
const GROUP_RE = new RegExp(`\\(\\s*${MARK}(?:\\s*(?:OR\\b|\\|)?\\s*${MARK})*\\s*\\)`, 'g');
const CHAIN_RE = new RegExp(`${MARK}(?:\\s*(?:OR\\b|\\|)?\\s*${MARK})+`, 'g');
const DANGLING_OR_RE = new RegExp(`(?:\\bOR|\\|)\\s*${MARK}|${MARK}\\s*(?:OR\\b|\\|)`);
const HOST_RE = /^[a-z0-9-]+(?:\.[a-z0-9-]+)*$/;
/** A bare suffix such as `site:gov`; a longer lone word is not a site. */
const MAX_BARE_SUFFIX = 4;
const MAX_PATH_WORDS = 4;
/** Longer text is not a typed query; the patterns above are only fast on one. */
const MAX_QUERY_CHARS = 2_000;
/** Suffixes that `www.` alone turns into one site, such as www.gov.uk. */
const COUNTRY_SUFFIX_RE = /^(?:ac|co|com|edu|gov|net|org)\.[a-z]{2}$/;

function parseTarget(raw: string): { host: string; path: string } | null {
  const value = raw.replace(/^https?:\/\//i, '').replace(/^\*?\./, '').replace(/[.,;:]+$/, '');
  let url: URL;
  try {
    url = new URL(`http://${value}`);
  } catch {
    return null;
  }
  const host = url.hostname;
  if (!HOST_RE.test(host)) return null;
  if (!host.includes('.') && !/^\*?\./.test(raw) && host.length > MAX_BARE_SUFFIX) return null;
  let path = url.pathname;
  try {
    path = decodeURIComponent(path);
  } catch {
    /* keep the encoded path */
  }
  return { host, path: path.replace(/\/+$/, '') };
}

/** Null when the query has no site operator that a domain filter can stand in for. */
export function parseSiteOperators(query: string, keepPathWords = true): SiteOperators | null {
  if (query.length > MAX_QUERY_CHARS) return null;
  const include = new Set<string>();
  const exclude = new Set<string>();
  const paths: string[] = [];
  const pathWords: string[] = [];
  let everyPath = true;

  // Text inside double quotes is a phrase, not an operator.
  const marked = query
    .replaceAll(MARK, ' ')
    .split(/("[^"]*")/)
    .map((part, i) =>
      i % 2 === 1
        ? part
        : part.replace(/(^|[\s(|])NOT\s+(?=site:)/g, '$1-').replace(OPERATOR_RE, (whole, before: string, minus: string, raw: string) => {
            const target = parseTarget(raw);
            // A domain filter has no path, so an excluded path stays with the engine.
            if (!target || (minus && target.path)) return whole;
            if (minus) {
              exclude.add(target.host);
              return before + MARK;
            }
            // Pages are listed with or without `www.`; an exclusion stays exact.
            const bare = target.host.replace(/^www\./, '');
            const host = COUNTRY_SUFFIX_RE.test(bare) ? target.host : bare;
            include.add(host);
            if (!target.path) everyPath = false;
            else {
              paths.push(host + target.path);
              pathWords.push(...target.path.split(/[^\p{L}\p{N}.]+/u).filter((w) => w.length > 1));
            }
            return before + MARK;
          }),
    )
    .join('');
  if (include.size === 0 && exclude.size === 0) return null;

  // A negated group would have to become exclusions; the engines get it as typed.
  if (new RegExp(`(?:-|\\bNOT\\s*)\\(\\s*${MARK}`).test(marked)) return null;
  const folded = marked.replace(GROUP_RE, MARK).replace(CHAIN_RE, MARK);
  // `words OR site:x` asks for either; a filter would turn it into both.
  if (DANGLING_OR_RE.test(folded)) return null;

  let rest = folded.replaceAll(MARK, ' ').replace(/\s+/g, ' ').trim();
  const have = new Set(rest.toLowerCase().split(/[^\p{L}\p{N}.]+/u));
  const missing = !keepPathWords ? [] : [...new Set(pathWords)].filter((w) => !have.has(w.toLowerCase())).slice(0, MAX_PATH_WORDS);
  rest = [rest, ...missing].filter(Boolean).join(' ');
  return {
    query: rest || [...include, ...exclude].join(' '),
    include: [...include],
    exclude: [...exclude],
    paths: everyPath ? paths : [],
  };
}

const within = (host: string, domain: string): boolean => {
  const d = domain.trim().toLowerCase().replace(/^\./, '');
  return host === d || host.endsWith(`.${d}`);
};

/** The input with its site operators moved to the domain filters, or the same
 * object when there is nothing to lift. Filters apply to a whole call, so an
 * array is lifted only when every query carries operators of the same kind. */
export function liftSiteOperators(input: SearchInput): { input: SearchInput; paths: string[] } {
  const unchanged = { input, paths: [] };
  const queries = Array.isArray(input.query) ? input.query : [input.query];
  if (queries.length === 0 || !queries.every((q) => typeof q === 'string')) return unchanged;
  const parsed = queries.map((q) => parseSiteOperators(q, !input.exact_match));
  if (!parsed.every((p) => p !== null)) return unchanged;

  const include = [...new Set(parsed.flatMap((p) => p.include))];
  if (include.length > 0 && parsed.some((p) => p.include.length === 0)) return unchanged;
  const exclude = [...new Set(parsed.flatMap((p) => p.exclude))];
  if (parsed.some((p) => p.exclude.length !== exclude.length)) return unchanged;
  // The caller's own allow list may be narrowed by an operator, never widened.
  const allowed = input.include_domains ?? [];
  if (allowed.length > 0 && !include.every((h) => allowed.some((d) => within(h, d)))) return unchanged;

  return {
    input: {
      ...input,
      query: Array.isArray(input.query) ? parsed.map((p) => p.query) : parsed[0].query,
      ...(include.length > 0 ? { include_domains: include } : {}),
      ...(exclude.length > 0
        ? { exclude_domains: [...new Set([...(input.exclude_domains ?? []), ...exclude])] }
        : {}),
    },
    paths: parsed.every((p) => p.paths.length > 0) ? parsed.flatMap((p) => p.paths) : [],
  };
}
