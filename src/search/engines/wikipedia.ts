import type { SearchEngine, SearchEngineOptions, RawSearchResult } from '../../types.js';
import { createLogger } from '../../logger.js';
import { engineHttpError, engineJson } from '../core/engine-base.js';
import { parseSiteOperators } from '../site-operator.js';

const log = createLogger('search');

/** The search API refuses longer queries. */
const MAX_QUERY_CHARS = 300;
const EDITION_RE = /^([a-z]{2,3}(?:-[a-z]+)*)\.wikipedia\.org$/;
/** Operators of web engines that the article index does not know. */
const FOREIGN_OPERATOR_RE = /(^|\s)-?(?:site|filetype|ext|inurl|before|after|related|cache):\S+/gi;

const covers = (domain: string, host: string): boolean => {
  const d = domain.trim().toLowerCase().replace(/^\./, '');
  return host === d || host.endsWith(`.${d}`);
};

/** The words to look up and the edition to ask, or null when the search leaves
 * Wikipedia out or has no words. */
function planRequest(query: string, options: SearchEngineOptions): { host: string; words: string } | null {
  const sites = parseSiteOperators(query, false);
  const include = [...(options.includeDomains ?? []), ...(sites?.include ?? [])];
  const exclude = [...(options.excludeDomains ?? []), ...(sites?.exclude ?? [])];
  const edition = include.map((d) => EDITION_RE.exec(d.trim().toLowerCase())?.[1]).find((l) => l && l !== 'www');
  const host = `${edition ?? (options.language ?? 'en').slice(0, 2).toLowerCase()}.wikipedia.org`;
  if (include.length > 0 && !include.some((d) => covers(d, host))) return null;
  if (exclude.some((d) => covers(d, host))) return null;

  let words = (sites?.query ?? query).replace(FOREIGN_OPERATOR_RE, ' ').replace(/[“”]/g, '"');
  if (words.length > MAX_QUERY_CHARS) words = words.slice(0, MAX_QUERY_CHARS).replace(/\s\S*$/, '');
  // A phrase in quotes is supported; a lone quote (5" pipe) is not a phrase.
  if ((words.match(/"/g) ?? []).length % 2 === 1) words = words.replaceAll('"', '');
  // Every word must be in the article, and few articles name Wikipedia.
  if (!words.includes('"')) words = words.replace(/\bwikipedia\b/gi, ' ').trim() || words;
  words = words.replace(/\s+/g, ' ').trim();
  return words ? { host, words } : null;
}

const NAMED_ENTITIES: Readonly<Record<string, string>> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' };

function plainText(html: string): string {
  return html
    .replace(/<[^<>]*>/g, '') // `<` ends the scan too, or a run of them takes quadratic time
    .replace(/&(?:#(\d{1,7})|#x([0-9a-f]{1,6})|([a-z]+));/gi, (whole, dec?: string, hex?: string, name?: string) => {
      if (name) return NAMED_ENTITIES[name.toLowerCase()] ?? whole;
      const code = dec ? Number(dec) : parseInt(hex!, 16);
      return code <= 0x10ffff ? String.fromCodePoint(code) : whole;
    })
    .replace(/\s+/g, ' ')
    .trim();
}

// Escaped as MediaWiki does, so the address equals the one other engines list.
function articleUrl(host: string, title: string): string {
  const path = encodeURIComponent(title.replace(/ /g, '_'))
    .replace(/%(?:3A|2F|2C|3B|40|24)/g, decodeURIComponent)
    .replace(/'/g, '%27');
  return `https://${host}/wiki/${path}`;
}

// MediaWiki's search API: free, no key. Useful as a low-weight authoritative
// signal in the general vertical — encyclopedic results dilute lexical brand
// collisions from Bing/DDG when the query is a real subject (e.g. "next" →
// Next.js, not the UK retailer next.co.uk).
// fork: upstream asks action=opensearch, which completes article titles and
// finds nothing for a query written as a sentence. This asks the full text.
export class WikipediaEngine implements SearchEngine {
  name = 'wikipedia';

  asksNothing(query: string, options: SearchEngineOptions = {}): boolean {
    return planRequest(query, options) === null;
  }

  async search(query: string, options: SearchEngineOptions = {}): Promise<RawSearchResult[]> {
    const timeoutMs = options.timeoutMs ?? 10000;
    const maxResults = options.maxResults ?? 10;
    const plan = planRequest(query, options);
    if (!plan) return [];

    const params = new URLSearchParams({
      action: 'query',
      list: 'search',
      format: 'json',
      formatversion: '2',
      srsearch: plan.words,
      srlimit: String(Math.min(Math.max(maxResults, 1), 20)),
      srnamespace: '0',
      srprop: 'snippet',
    });
    const url = `https://${plan.host}/w/api.php?${params}`;

    log.debug('querying wikipedia full-text search', { query: plan.words, host: plan.host });

    const response = await fetch(url, {
      signal: AbortSignal.timeout(timeoutMs),
      headers: {
        'User-Agent': 'wigolo/0.1 (https://github.com/KnockOutEZ/wigolo)',
        'Accept': 'application/json',
      },
    });

    if (!response.ok) throw engineHttpError('Wikipedia', response);

    const body = await engineJson(response);
    // The API reports its own errors in a 200 answer.
    const error = (body as { error?: { code?: unknown; info?: unknown } } | null)?.error;
    if (error) throw new Error(`Wikipedia API error ${String(error.code)}: ${String(error.info)}`);
    return this.parseResults(body, maxResults, plan.host);
  }

  parseResults(body: unknown, maxResults: number, host = 'en.wikipedia.org'): RawSearchResult[] {
    const rows = (body as { query?: { search?: unknown } } | null)?.query?.search;
    if (!Array.isArray(rows)) return [];

    const results: RawSearchResult[] = [];
    for (const [i, row] of (rows as Array<{ title?: unknown; snippet?: unknown }>).slice(0, maxResults).entries()) {
      if (typeof row?.title !== 'string' || !row.title) continue;
      results.push({
        title: row.title,
        url: articleUrl(host, row.title),
        snippet: typeof row.snippet === 'string' ? plainText(row.snippet) : '',
        relevance_score: 1 - i / Math.max(rows.length, 1),
        engine: 'wikipedia',
      });
    }
    return results;
  }
}
