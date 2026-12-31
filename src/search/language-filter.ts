import { detectAll } from 'tinyld';
import { createLogger } from '../logger.js';
import { copyScript } from './bing-script.js';

const MIN_DETECT_CHARS = 12;
const MIN_CONFIDENCE = 0.1;

// Languages that use Latin script — used to avoid false positives when target is Latin.
const LATIN_LANGS = new Set([
  'en', 'es', 'fr', 'pt', 'de', 'it', 'nl', 'da', 'sv', 'no', 'fi', 'is',
  'pl', 'cs', 'sk', 'hu', 'ro', 'hr', 'sl', 'lt', 'lv', 'et', 'tr', 'vi',
  'id', 'ms', 'tl', 'sw', 'af', 'ca', 'gl', 'eu', 'ga', 'cy', 'mt', 'sq',
  'lb', 'fo', 'ber', 'so', 'ha', 'yo', 'ig', 'zu', 'xh', 'st', 'tn',
]);

const log = createLogger('language-filter');

export interface RawSearchResult {
  url: string;
  title: string;
  snippet: string;
  engine: string;
  [k: string]: unknown;
}

export interface DiscardedResult<T extends RawLike = RawSearchResult> {
  result: T;
  reason: 'invalid_url' | 'language_mismatch' | 'engine_batch_dropped';
}

export interface FilterOptions {
  target: string;            // ISO-639 code, e.g. 'en'
  dropThreshold: number;     // fraction of batch non-target before drop, e.g. 0.4
}

export interface FilterResult<T extends RawLike = RawSearchResult> {
  results: T[];
  discarded: DiscardedResult<T>[];
  warnings: string[];
}

interface RawLike {
  url: string;
  title: string;
  snippet: string;
  engine: string;
}

function isValidUrl(u: string): boolean {
  try {
    const parsed = new URL(u);
    return parsed.protocol === 'http:' || parsed.protocol === 'https:';
  } catch {
    return false;
  }
}

function detectLang(text: string): string {
  const t = text?.trim() ?? '';
  if (t.length < MIN_DETECT_CHARS) return 'und';
  try {
    const ranked = detectAll(t);
    const top = ranked[0];
    if (!top || top.accuracy < MIN_CONFIDENCE) return 'und';
    return top.lang || 'und';
  } catch {
    return 'und';
  }
}

export function filterByLanguage<T extends RawLike>(
  results: T[],
  opts: FilterOptions,
): FilterResult<T> {
  const discarded: DiscardedResult<T>[] = [];
  const warnings: string[] = [];

  // Step 1: drop invalid URLs first
  const urlValid: T[] = [];
  for (const r of results) {
    if (!isValidUrl(r.url)) {
      discarded.push({ result: r, reason: 'invalid_url' });
      continue;
    }
    urlValid.push(r);
  }

  if (urlValid.length === 0) return { results: [], discarded, warnings };

  // Step 2: per-engine batch language check
  const byEngine = new Map<string, T[]>();
  for (const r of urlValid) {
    const arr = byEngine.get(r.engine) ?? [];
    arr.push(r);
    byEngine.set(r.engine, arr);
  }

  const targetIsLatin = LATIN_LANGS.has(opts.target);
  const isMismatch = (lang: string): boolean => {
    if (lang === opts.target || lang === 'und') return false;
    // Script-aware: Latin-target vs Latin-detected is treated as a match
    // because tinyld misclassifies short Latin-script text into other Latin
    // languages with low confidence.
    if (targetIsLatin && LATIN_LANGS.has(lang)) return false;
    return true;
  };

  const kept: T[] = [];
  for (const [engine, batch] of byEngine) {
    let nonTarget = 0;
    const langs = batch.map(r => detectLang(`${r.title} ${r.snippet}`));
    for (const l of langs) if (isMismatch(l)) nonTarget += 1;
    const ratio = nonTarget / batch.length;

    if (ratio > opts.dropThreshold) {
      warnings.push(
        `engine_language_mismatch: ${engine} returned ${Math.round(ratio * 100)}% non-${opts.target}; batch dropped`,
      );
      for (const r of batch) discarded.push({ result: r, reason: 'engine_batch_dropped' });
      log.warn('dropped engine batch for language mismatch', { engine, ratio });
      continue;
    }

    // Drop individual non-target results inside an otherwise-fine batch
    for (let i = 0; i < batch.length; i += 1) {
      if (isMismatch(langs[i])) {
        discarded.push({ result: batch[i], reason: 'language_mismatch' });
      } else {
        kept.push(batch[i]);
      }
    }
  }

  return { results: kept, discarded, warnings };
}

// Apply filterByLanguage but recover when the filter empties a non-empty raw
// set. Two-step recovery:
//   1. Retry with dropThreshold disabled (batch-drop turned off) so individual
//      target-language hits inside noisy batches survive instead of being
//      collateral damage. Preserves the integration-test invariant that one
//      English result among three Chinese ones still surfaces.
//   2. If still empty, return the URL-valid raw set with a relaxed warning —
//      this covers the May-24 bench failure mode where every engine batch was
//      non-target (e.g. news verticals returning only foreign-language hits).
export function filterByLanguageWithFallback<T extends RawLike>(
  results: T[],
  opts: FilterOptions,
): FilterResult<T> {
  if (results.length === 0) {
    return filterByLanguage(results, opts);
  }
  const filtered = filterByLanguage(results, opts);
  if (filtered.results.length > 0) return filtered;

  // Recovery step 1: disable batch drop, keep per-result lang filter.
  const perResult = filterByLanguage(results, { ...opts, dropThreshold: 1.0 });
  if (perResult.results.length > 0) {
    return {
      results: perResult.results,
      discarded: perResult.discarded,
      warnings: [
        ...filtered.warnings,
        `language_filter_relaxed: strict batch drop emptied results; ` +
          `falling back to per-result lang filter with target=${opts.target}.`,
      ],
    };
  }

  // Recovery step 2: every result is non-target. Surface the raw set with a
  // warning so the caller can communicate the relaxation explicitly.
  const urlValid = results.filter((r) => isValidUrl(r.url));
  if (urlValid.length === 0) return filtered;

  return {
    results: urlValid,
    discarded: filtered.discarded.filter((d) => d.reason === 'invalid_url'),
    warnings: [
      ...filtered.warnings,
      `language_filter_relaxed: every engine batch failed the language check for target=${opts.target}; ` +
        `returning ${urlValid.length} unfiltered result(s) to avoid an empty response. ` +
        `Pass an explicit language= or refine the query if results look wrong.`,
    ],
  };
}

// fork: the filter above accepts any Latin-script language for an English
// search, and the aggregator's engines do not all honour a language setting, so
// Czech pages took the first places of English searches. Such a page is moved
// below the others, never dropped: it may still be the only relevant one.
const STRONG_CONFIDENCE = 0.5;
// The detector gives plain English titles full confidence as another language,
// so a page must also carry accented words, and not only a name or two.
const MIN_ACCENTED_WORDS = 3;
const MIN_ACCENTED_SHARE = 0.2;
/** Letters that settle the language without the detector. */
const OWN_LETTERS: ReadonlyArray<readonly [lang: string, letters: RegExp]> = [
  ['cs', /[ěřů]/u],
  ['sk', /[ľĺŕ]/u],
];
// The detector confuses these with each other.
const LANGUAGE_GROUP: Readonly<Record<string, string>> = { sk: 'cs', no: 'da', sl: 'hr', ms: 'id' };
const groupOf = (lang: string): string => LANGUAGE_GROUP[lang] ?? lang;
// Two such words make a text English, one of them a word that other languages in
// Latin script do not use: `best i test` is Norwegian, `is ilanlari` Turkish.
const ENGLISH_ONLY = new Set([
  'the', 'with', 'from', 'this', 'that', 'your', 'how', 'what', 'when', 'where', 'which', 'why', 'does', 'should',
]);
const ENGLISH_SHARED = new Set(['and', 'are', 'best', 'can', 'do', 'for', 'in', 'is', 'it', 'of', 'on', 'or', 'to']);

/** Enough to tell the language; longer text only costs time. */
const MAX_JUDGED_CHARS = 1_000;
const judged = (text: string): string => text.slice(0, MAX_JUDGED_CHARS);
const wordsOf = (text: string): string[] => [...new Set(text.normalize('NFC').toLowerCase().match(/\p{L}+/gu) ?? [])];
const isAccented = (word: string): boolean => /[^a-z]/u.test(word);
const unaccented = (word: string): string => word.normalize('NFD').replace(/\p{M}/gu, '');

/** The language group of a page that is clearly not English, else null. */
function strongOtherLanguage(text: string): string | null {
  const words = wordsOf(text);
  const accented = words.filter(isAccented);
  if (accented.length < MIN_ACCENTED_WORDS || accented.length / words.length < MIN_ACCENTED_SHARE) return null;
  for (const [lang, letters] of OWN_LETTERS) {
    if (accented.some((w) => letters.test(w))) return groupOf(lang);
  }
  const top = detectAll(text)[0];
  if (!top || top.accuracy < STRONG_CONFIDENCE || top.lang === 'en' || !LATIN_LANGS.has(top.lang)) return null;
  return groupOf(top.lang);
}

function hasEnglishWords(words: readonly string[]): boolean {
  const only = words.filter((w) => ENGLISH_ONLY.has(w)).length;
  return only > 0 && only + words.filter((w) => ENGLISH_SHARED.has(w)).length >= 2;
}

/** Whether a page may be taken for English: it says so, or it is long enough to
 * show accents and has next to none. The detector misses many short snippets. */
function looksEnglish(page: string): boolean {
  const words = wordsOf(page);
  return hasEnglishWords(words) || (words.length >= 6 && words.filter(isAccented).length <= 1);
}

/** Whether the page has the word in some inflected form: `letenky` finds `letenek`. */
function hasInflected(page: readonly string[], word: string): boolean {
  const stem = word.slice(0, Math.max(4, word.length - 2));
  return page.some((w) => w.startsWith(stem));
}

/** Whether the page has the word itself, or with a short ending on either. */
function hasWord(page: readonly string[], word: string): boolean {
  return page.some((w) => w.startsWith(word) || (w.length >= 4 && word.length - w.length <= 2 && word.startsWith(w)));
}

/** Whether a page in `lang` may be moved down for this query. Most short
 * queries have no detectable language. Those count as English against Czech and
 * Slovak pages only, the ones the aggregator returns unasked; a page in any
 * other language is moved down only when the query is clearly English.
 * Unless the query has English function words, a query word on the page keeps
 * the page in place: `recepty praha` is Czech. A brand or place name says
 * nothing about the language, so a word that is on an English page of the same
 * set as well does not count. */
function queryRulesOut(query: string, lang: string, page: string, englishPages: readonly string[][]): boolean {
  const top = query.trim().length < MIN_DETECT_CHARS ? undefined : detectAll(query)[0];
  const sure = (top?.accuracy ?? 0) >= STRONG_CONFIDENCE;
  // A weak guess for Czech is noise (`dyson v15 review`); the words decide below.
  if (top && groupOf(top.lang) === lang && (sure || lang !== 'cs')) return false;
  const words = wordsOf(query);
  if (hasEnglishWords(words)) return true;
  if (!(sure && top?.lang === 'en') && (lang !== 'cs' || words.some(isAccented))) return false;
  const onPage = wordsOf(page).map(unaccented);
  return !words.map(unaccented).some((w) =>
    w.length >= 4 && hasInflected(onPage, w) && !englishPages.some((other) => hasWord(other, w)));
}

/** Moves pages that are clearly in neither English nor the language of any
 * query below the others, in stable order. Does nothing when the caller set a
 * language. A moved page's score is capped at the lowest score above it, so a
 * later sort by score keeps it there. */
export function demoteOtherLanguages<T extends { title: string; snippet: string; relevance_score: number }>(
  queries: string | readonly string[],
  results: T[],
  language?: string,
  eligible: (result: T) => boolean = () => true,
): T[] {
  if (language || results.length < 2) return results;
  const asked = (typeof queries === 'string' ? [queries] : queries).map(judged);
  const pages = results.map((r) => judged(`${r.title} ${r.snippet}`));
  const langs = pages.map(strongOtherLanguage);
  if (langs.every((lang) => lang === null)) return results;
  const englishPages = pages
    .filter((page, i) => langs[i] === null && looksEnglish(page))
    .map((page) => wordsOf(page).map(unaccented));
  const kept: T[] = [];
  const moved: T[] = [];
  results.forEach((r, i) => {
    const lang = langs[i];
    const out = lang !== null && eligible(r) && asked.every((q) => queryRulesOut(q, lang, pages[i], englishPages));
    (out ? moved : kept).push(r);
  });
  if (moved.length === 0 || kept.length === 0) return results;
  log.debug('moved pages in another language down', { moved: moved.length, kept: kept.length });
  const cap = Math.min(...kept.map((r) => r.relevance_score));
  return [
    ...kept,
    ...moved.map((r) => (r.relevance_score > cap ? copyScript({ ...r, relevance_score: cap }, r) : r)),
  ];
}
