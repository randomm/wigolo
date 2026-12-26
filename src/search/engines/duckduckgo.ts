import { parseHTML } from 'linkedom';
import type { SearchEngine, SearchEngineOptions, RawSearchResult } from '../../types.js';
import { createLogger } from '../../logger.js';
import { normalizeResultUrl } from '../url-unwrap.js';
import { isCaptchaHtml } from './challenge-page.js';
import { EngineSession } from '../../fetch/tls-session.js';
import { EngineChallengeError, engineHttpError } from '../core/engine-base.js';

const log = createLogger('search');

const FORM_URL = 'https://lite.duckduckgo.com/lite/';

/**
 * One browser identity for every DuckDuckGo request in the process, shared by
 * all DuckDuckGoEngine instances. Measured from a developer machine: plain
 * Node requests were challenged (HTTP 202) at once; a Chrome connection
 * profile got the no-script endpoint to answer 20 of 20 probe queries sent as
 * a POST form, and 0 of 2 sent as a GET. The macOS profile is the one
 * measured. The warm-up is the visit to the form page a person would make.
 */
const ddgSession = new EngineSession({
  engine: 'duckduckgo',
  browser: 'chrome_142',
  os: 'macos',
  warmupUrl: FORM_URL,
  headers: { 'Accept-Language': 'en-US,en;q=0.9' },
});

export function _resetDuckDuckGoSessionForTests(): Promise<void> {
  return ddgSession.discard();
}

/** Ready the DuckDuckGo session at server start; see EngineSession.warm(). */
export function warmDuckDuckGoSession(): Promise<boolean> {
  return ddgSession.warm();
}

// DDG Lite sometimes prefixes snippets with dates like "Jan 15, 2025 -" or "2025-01-15 ·"
const DATE_SNIPPET_PATTERN = /^(\w{3}\s+\d{1,2},\s+\d{4}|\d{4}-\d{2}-\d{2})\s*[·—–-]/;

function parseDateFromSnippet(snippet: string): string | undefined {
  const match = snippet.trim().match(DATE_SNIPPET_PATTERN);
  if (!match) return undefined;
  const d = new Date(match[1]);
  return isNaN(d.getTime()) ? undefined : d.toISOString();
}

export class DuckDuckGoEngine implements SearchEngine {
  name = 'duckduckgo';

  async search(query: string, options: SearchEngineOptions = {}): Promise<RawSearchResult[]> {
    const timeoutMs = options.timeoutMs ?? 10000;
    const maxResults = options.maxResults ?? 10;

    // The fields the no-script search form submits. Only the first page is
    // read: a further page needs the token this page carries.
    let kl = '';
    if (options.country) {
      const lang = (options.language ?? 'en').slice(0, 2).toLowerCase();
      kl = `${options.country.toLowerCase()}-${lang}`;
    }
    const body = new URLSearchParams({ q: query, kl, df: '' }).toString();

    log.debug('scraping duckduckgo', { query });

    let response = await ddgSession.fetch(FORM_URL, {
      method: 'POST',
      body,
      timeoutMs,
      headers: {
        'Accept-Language': options.language ?? 'en-US,en;q=0.9',
        'Content-Type': 'application/x-www-form-urlencoded',
        Origin: 'https://lite.duckduckgo.com',
        Referer: FORM_URL,
        'Sec-Fetch-Site': 'same-origin',
        'Sec-Fetch-User': '?1',
      },
    });

    // 202 is DuckDuckGo's challenge page, not a result page.
    // fork: egress-proxy-ssrf — the no-script form POST only answers when the connection
    // reads as a browser, which is the TLS-impersonating session tier; EngineSession
    // carries that tier through a delegated proxy, but goes out plain when the tier is missing or
    // any other proxy applies, and DDG often challenges the plain POST. The plain lite GET with the same fields is what answered behind the squid for the
    // whole pre-0.3.6 line, so a challenged POST retries exactly once as a GET before the
    // challenge stands. Only 202 triggers it: a captcha page or error status rests directly,
    // as measured.
    let challenged = false;
    if (response.status === 202) {
      challenged = true;
      const liteUrl = `${FORM_URL}?${new URLSearchParams({ q: query, kl, df: '' })}`;
      response = await ddgSession.fetch(liteUrl, {
        method: 'GET',
        timeoutMs,
        headers: {
          'Accept-Language': options.language ?? 'en-US,en;q=0.9',
          Referer: FORM_URL,
          'Sec-Fetch-Site': 'same-origin',
        },
      });
      if (response.status === 202) throw new EngineChallengeError('DDG returned 202 challenge');
    }

    const results = this.parseResults(response.text, maxResults);
    // A fallback that answered a page without results was not answered: treat it
    // as the challenge it stands in for — an empty success would hide a block
    // behind an empty result set. An ERROR status is not that: it goes to the
    // engineHttpError gate below, so a transient 5xx rests as a generic error
    // (and can retry) instead of being misread as a ten-minute challenge.
    if (challenged && response.status >= 200 && response.status < 300 && results.length === 0) {
      throw new EngineChallengeError('DDG lite GET fallback returned no results after the 202 challenge');
    }
    // A page that parsed to results is a result page, even if it carries a
    // captcha widget. A challenge page is a challenge whatever its status.
    if (results.length === 0 && isCaptchaHtml(response.text)) {
      throw new EngineChallengeError('DDG returned a challenge page');
    }
    if (response.status < 200 || response.status >= 300) throw engineHttpError('DDG', response);
    return results;
  }

  parseResults(html: string, maxResults: number): RawSearchResult[] {
    const { document } = parseHTML(html);
    const results: RawSearchResult[] = [];

    const links = document.querySelectorAll('a.result-link');
    const snippets = document.querySelectorAll('.result-snippet');

    const total = Math.min(links.length, maxResults);

    for (let i = 0; i < total; i++) {
      const link = links[i];
      const snippet = snippets[i];
      const href = link?.getAttribute('href');
      const title = link?.textContent?.trim();

      if (href && title) {
        const snippetText = snippet?.textContent?.trim() ?? '';
        const published_date = parseDateFromSnippet(snippetText);

        results.push({
          title,
          url: normalizeResultUrl(href),
          snippet: snippetText,
          relevance_score: 1 - i / Math.max(links.length, 1),
          engine: 'duckduckgo',
          ...(published_date ? { published_date } : {}),
        });
      }
    }

    return results;
  }
}
