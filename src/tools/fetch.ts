import { createHash } from 'node:crypto';
import type { FetchInput, FetchOutput, CachedContent, StageError, StageResult, LinkDetail } from '../types.js';
import { describeFetchError } from '../fetch/error-describe.js';
import { detectBlockedPage } from '../fetch/blocked-page.js';
import type { SmartRouter } from '../fetch/router.js';
import { getExtractProvider } from '../providers/extract-provider.js';
import { getCachedContent, cacheContent, isCacheUsable } from '../cache/store.js';
import { getConfig } from '../config.js';
import { detectRawBody, isMangledRow } from '../extraction/raw-body.js';
import { extractLinksAndImages, extractLinkDetails, extractSection } from '../extraction/markdown.js';
import { detectChange } from '../cache/change-detector.js';
import { getEmbeddingService } from '../embedding/embed.js';
import { truncateSmartlyKept, surrogateSafeEnd, TRUNC_MARKER } from '../search/truncate.js';
import { tokenCutPoint, MARKER_TOKEN_BUDGET } from '../search/tokens.js';
import { buildEvidenceFromMarkdown } from '../search/evidence.js';
import { resolveMode } from '../util/mode.js';
import { createLogger } from '../logger.js';
import { guardFetchUrl } from '../watch/ssrf.js';
import { isResponseTooLarge } from '../fetch/read-capped.js';

const log = createLogger('fetch');

const DEFAULT_MAX_TOKENS_OUT = 4000;
// Fetch is single-URL — users explicitly want the body. Keep a generous cap
// that fits typical MCP tool-result limits (~25k tokens) but prevents huge
// pages (full doc sites) from blowing the cap. Override via max_tokens_out.
const DEFAULT_FETCH_BODY_TOKENS = 16000;
// When the caller asks for a tight markdown budget, also clip the
// auxiliary arrays — large doc pages emit thousands of links/images that
// otherwise blow the user-requested response size.
const AUX_FIELD_CAP_WHEN_CHARS_BOUNDED = 50;
const AUX_FIELD_CAP_WHEN_TIGHT = 20;

/**
 * Precise URL validation for the fetch tool. Callers can pass a localhost
 * URL with an out-of-range port (e.g. localhost:99999) and get a vague
 * TypeError / cache-miss surface instead of a clear "invalid port"
 * message. This validator
 * runs BEFORE any cache/router code, identifies the failure shape, and
 * returns a structured envelope the handler turns into a stage error.
 *
 * Localhost URLs with a VALID port are accepted (the docs promise local
 * dev servers work).
 */
function validateFetchUrl(raw: unknown): { ok: true } | { ok: false; reason: string; hint?: string } {
  if (typeof raw !== 'string' || raw.length === 0) {
    return { ok: false, reason: 'url is required and must be a non-empty string' };
  }
  // Detect localhost-with-bad-port BEFORE the URL constructor, since the
  // constructor's TypeError message reads "Invalid URL" without saying
  // what's actually wrong. Scope to the loopback hostnames so a real bad
  // URL still gets the generic message.
  const portMatch = raw.match(/^https?:\/\/(localhost|127\.0\.0\.1|\[?::1\]?)(?::([^\/?#]*))?/i);
  if (portMatch && portMatch[2] !== undefined) {
    const portStr = portMatch[2];
    const portNum = Number(portStr);
    if (!/^\d+$/.test(portStr) || !Number.isFinite(portNum) || portNum < 1 || portNum > 65535) {
      return {
        ok: false,
        reason: `invalid port "${portStr}" — localhost URLs require a valid port in 1-65535`,
        hint: 'Use a port in 1-65535 (e.g. localhost:3000). Localhost itself is allowed for fetch/crawl; only the port is rejected.',
      };
    }
  }
  if (!URL.canParse(raw)) {
    return {
      ok: false,
      reason: `url is not a valid absolute URL: ${JSON.stringify(raw)}`,
      hint: 'Pass a fully qualified http(s) URL (e.g. "https://example.com/path").',
    };
  }
  return { ok: true };
}

function capAuxFields(out: FetchOutput, maxContentChars?: number): void {
  if (maxContentChars === undefined) return;
  const cap = maxContentChars <= 4000 ? AUX_FIELD_CAP_WHEN_TIGHT : AUX_FIELD_CAP_WHEN_CHARS_BOUNDED;
  if (out.links && out.links.length > cap) out.links = out.links.slice(0, cap);
  if (out.images && out.images.length > cap) out.images = out.images.slice(0, cap);
  // fork: link_details follow links, so they take the same cap.
  if (out.link_details && out.link_details.length > cap) out.link_details = out.link_details.slice(0, cap);
}

// fork: resumable content windows. A window is the slice of the source (the
// full extracted markdown, or the matched section) that starts at start_index.
// The presentation budgets clip it in order, and each reports how much source
// text it kept, so next_start_index never depends on searching for the marker.
interface ContentWindow {
  /** Source characters, counted from the window start, that the text carries. */
  kept: number;
  /** Whether the returned text ends with the truncation marker. */
  marker: boolean;
}

interface WindowedBody {
  /** Source from start_index on. */
  rest: string;
  /** Length of the source before windowing. */
  total: number;
  start: number;
  win: ContentWindow;
  /** Full extracted markdown, hashed for content_hash when the row carries none. */
  fullMarkdown: string;
}

function makeWindowedBody(source: string, fullMarkdown: string, input: FetchInput): WindowedBody {
  const start = input.start_index ?? 0;
  const rest = source.slice(start);
  return { rest, total: source.length, start, win: clipChars(rest, input), fullMarkdown };
}

function windowText(body: WindowedBody): string {
  return body.rest.slice(0, body.win.kept) + (body.win.marker ? TRUNC_MARKER : '');
}

// Stages 1 and 2: max_chars (a plain cut, no marker), then max_content_chars.
function clipChars(rest: string, input: FetchInput): ContentWindow {
  let kept = rest.length;
  let marker = false;
  if (input.max_chars !== undefined && kept > input.max_chars) {
    kept = surrogateSafeEnd(rest, Math.max(0, input.max_chars));
  }
  if (input.max_content_chars !== undefined) {
    const r = truncateSmartlyKept(rest.slice(0, kept), input.max_content_chars);
    kept = r.kept;
    marker = r.truncated;
  }
  return { kept, marker };
}

// Stage 3: max_tokens_out, applied last to the text stages 1 and 2 produced.
function clipTokens(rest: string, win: ContentWindow, maxTokens: number): ContentWindow {
  const src = rest.slice(0, win.kept);
  const cut = tokenCutPoint(src, maxTokens);
  if (cut !== null) return { kept: cut, marker: true };
  if (!win.marker || tokenCutPoint(src + TRUNC_MARKER, maxTokens) === null) return win;
  // The source fits on its own but not with the marker: reserve room for it.
  return { kept: tokenCutPoint(src, maxTokens - MARKER_TOKEN_BUDGET) ?? win.kept, marker: true };
}

// A windowed call must make progress, or the agent loops on the same offset.
// When no source text survived the budgets, take one code point instead.
function ensureProgress(body: WindowedBody, windowed: boolean): void {
  if (!windowed || body.win.kept > 0 || body.rest.length === 0) return;
  const size = (body.rest.codePointAt(0) ?? 0) > 0xffff ? 2 : 1;
  body.win = { kept: size, marker: size < body.rest.length };
}

function applyWindowFields(output: FetchOutput, input: FetchInput, body: WindowedBody): void {
  const clipped = body.win.kept < body.rest.length;
  if (input.start_index === undefined && !clipped) return;
  output.total_chars = body.total;
  if (clipped && body.win.kept > 0 && (input.include_full_markdown ?? true)) {
    output.next_start_index = body.start + body.win.kept;
  }
  if (output.content_hash === undefined) {
    output.content_hash = createHash('sha256').update(body.fullMarkdown).digest('hex');
  }
}

// fork: link_details for the returned links, read from the markdown they describe.
function linkDetailsFor(links: string[], markdown: string): LinkDetail[] {
  const byUrl = new Map(extractLinkDetails(markdown).map((d) => [d.url, d] as const));
  return links.map((url) => byUrl.get(url) ?? { url, text: '' });
}

// fork: an error page with less text than this says nothing beyond its status.
const NEAR_EMPTY_ERROR_CHARS = 200;
// Longer Markdown is never near-empty. This also bounds the patterns below.
const NEAR_EMPTY_ERROR_SCAN_CHARS = 20_000;
const CJK = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/gu;

// fork: raw bodies.
const MANGLED_ROW_WARNING = 'This is an old cached copy of a text file. Its line breaks and punctuation may be damaged. Fetch it without mode:cache for the exact text.';

function httpErrorHint(status: number): string {
  if (status === 404 || status === 410) return 'Check the address: the page, file or branch may have moved or never existed. Or search for the page';
  if (status === 403 || status === 451) return 'The site refuses this server; a retry will not help. Use another source';
  if (status === 401) return 'The page is private or needs a login. Use another source';
  if (status === 429) return 'The site is limiting requests. Wait a minute before fetching from it again, or use another source';
  if (status >= 500) return 'The site has a fault. Try again later or use another source';
  return 'The site did not accept this request. Check the address or use another source';
}

function httpError(status: number, text: string, maxChars = 200): { ok: false } & StageError {
  const snippet = text.slice(0, maxChars).trim();
  return {
    ok: false,
    error: `http_${status}`,
    error_reason: `Upstream returned HTTP ${status}${snippet ? `: ${snippet}` : ''}`,
    stage: 'fetch',
    http_status: status,
    hint: httpErrorHint(status),
  };
}

// fork: the error for an HTML error page whose extracted text is near-empty.
// A long one may help the agent, so it stays a page with `http_status`.
function emptyErrorPage(status: number | null | undefined, markdown: string): ({ ok: false } & StageError) | undefined {
  if (typeof status !== 'number' || status < 400) return undefined;
  if (markdown.length > NEAR_EMPTY_ERROR_SCAN_CHARS) return undefined;
  const text = markdown
    .replace(/\]\([^)]*\)/g, ']') // link addresses are not text
    .replace(/[\s#*_>|[\]!-]+/g, ' ')
    .trim();
  // One Chinese, Japanese or Korean character says about as much as four Latin ones.
  const weight = text.length + 3 * (text.match(CJK)?.length ?? 0);
  if (weight >= NEAR_EMPTY_ERROR_CHARS) return undefined;
  // The reason keeps the page's links: "moved to <address>" is worth having.
  return httpError(status, markdown.replace(/!\[[^\]]*\]\([^)]*\)/g, '').replace(/\s+/g, ' ').trim(), 400);
}

async function attachEvidence(
  output: FetchOutput,
  input: FetchInput,
  body: WindowedBody,
): Promise<void> {
  const windowed = input.start_index !== undefined;
  ensureProgress(body, windowed);
  const markdown = windowText(body);
  const includeFull = input.include_full_markdown ?? true;
  if (markdown) {
    const maxTokensOut = input.max_tokens_out ?? DEFAULT_MAX_TOKENS_OUT;
    const evidence = await buildEvidenceFromMarkdown(
      output.title || output.url,
      output.title,
      output.url,
      markdown,
      { maxTokensOut, maxItems: 1 },
    );
    if (evidence.length > 0) output.evidence = evidence;
  }
  if (!includeFull) {
    output.markdown = '';
  } else if (markdown) {
    body.win = clipTokens(body.rest, body.win, input.max_tokens_out ?? DEFAULT_FETCH_BODY_TOKENS);
    ensureProgress(body, windowed);
    output.markdown = windowText(body);
  }
  applyWindowFields(output, input, body);
}

function formatCachedResponse(
  cached: CachedContent,
  input: FetchInput,
): { out: FetchOutput; body: WindowedBody } {
  let markdown = cached.markdown;
  let sectionMatched: boolean | undefined;
  let links = JSON.parse(cached.links || '[]') as string[];
  let images = JSON.parse(cached.images || '[]') as string[];

  if (input.section) {
    const result = extractSection(markdown, input.section, input.section_index);
    markdown = result.matched ? result.content : '';
    sectionMatched = result.matched;
    if (result.matched) {
      const sectionAssets = extractLinksAndImages(markdown);
      links = sectionAssets.links;
      images = sectionAssets.images;
    } else {
      links = [];
      images = [];
    }
  }

  // section_matched=false must NOT serve the full body —
  // returning the whole page when the caller explicitly asked for a section
  // is a classic "silent-failure" mode. Empty the body and leave
  // section_matched=false visible so the caller can branch.
  if (sectionMatched === false) {
    markdown = '';
  }

  const linkDetails = input.include_link_text ? linkDetailsFor(links, markdown) : undefined;
  const body = makeWindowedBody(markdown, cached.markdown, input);
  const out: FetchOutput = {
    url: cached.url,
    title: cached.title,
    markdown: windowText(body),
    metadata: {
      ...JSON.parse(cached.metadata || '{}'),
      ...(sectionMatched !== undefined ? { section_matched: sectionMatched } : {}),
    },
    links,
    images,
    cached: true,
    cached_at: cached.fetchedAt,
    fetch_method: 'cache',
    // Full-body fingerprint from the cached row (sha256 of the full
    // markdown at cache-write time). Matches the fresh-fetch content_hash so
    // change-detection consumers get a stable value on cache hits too. Guard
    // against a legacy row with an empty hash.
    ...(cached.contentHash ? { content_hash: cached.contentHash } : {}),
    // Surface the recorded HTTP status when available. Null
    // means the row predates the column; we simply omit the field.
    ...(typeof cached.httpStatus === 'number' ? { http_status: cached.httpStatus } : {}),
    // Carry the cached render-completeness label so a served shell row (e.g. in
    // cache-only mode, where no live refetch is possible) still warns the caller.
    ...(cached.contentCompleteness ? { content_completeness: cached.contentCompleteness } : {}),
    ...(linkDetails ? { link_details: linkDetails } : {}),
  };
  const blocked = detectBlockedPage(cached.httpStatus ?? 200, cached.rawHtml);
  if (blocked) out.blocked = blocked;
  capAuxFields(out, input.max_content_chars);
  return { out, body };
}

export async function handleFetch(
  input: FetchInput,
  router: SmartRouter,
  opts: { waitForHost?: boolean } = {}, // fork: 429
): Promise<StageResult<FetchOutput>> {
  const mode = resolveMode(input.mode);
  const _fetchStart = Date.now();
  const stampTime = (out: FetchOutput): FetchOutput => {
    out.response_time_ms = Date.now() - _fetchStart;
    return out;
  };

  // fork: start_index is a character offset; anything but a non-negative integer is refused.
  if (input.start_index !== undefined && (!Number.isSafeInteger(input.start_index) || input.start_index < 0)) {
    return {
      ok: false,
      error: 'invalid_input',
      error_reason: 'start_index must be a non-negative integer',
      stage: 'fetch',
    };
  }

  // Pre-validate the URL so an invalid-port error reads as
  // "invalid port" rather than the downstream "URL not in cache" / generic
  // TypeError surface. Localhost URLs (localhost:3000) are explicitly
  // accepted — the docs promise they work — provided the port is parseable.
  const urlValidation = validateFetchUrl(input.url);
  if (!urlValidation.ok) {
    return {
      ok: false,
      error: 'invalid_url',
      error_reason: urlValidation.reason,
      stage: 'fetch',
      hint: urlValidation.hint,
    };
  }

  // SSRF guard — same gate the `watch` tool uses, but with loopback exempted
  // for fetch/crawl. Blocks private LAN ranges, link-local (incl. cloud
  // metadata endpoints like 169.254.169.254), and metadata hostnames.
  // Set WIGOLO_FETCH_ALLOW_PRIVATE=1 to opt into the old permissive
  // behaviour for home LAN devices.
  const ssrf = guardFetchUrl(input.url!, 'url', {
    allowPrivate: getConfig().fetchAllowPrivate,
  });
  if (!ssrf.ok) {
    return {
      ok: false,
      error: 'invalid_url',
      error_reason: ssrf.reason,
      stage: 'fetch',
      hint: ssrf.hint,
    };
  }

  try {
    // Stealth mode is the retry-past-a-block escape hatch: it must always
    // fetch fresh, never replay a stale cached row (which may carry a
    // previously-cached anti-bot 403 body). Treat it like force_refresh.
    if (!input.force_refresh && mode !== 'stealth') {
      // fork: damaged text is better than none when only the cache may be read.
      const cached = mode === 'cache'
        ? getCachedContent(input.url, { allowMangled: true })
        : getCachedContent(input.url);
      if (cached && (!input.actions || input.actions.length === 0)) {
        const staleMaxSeconds = mode === 'cache' ? getConfig().fastStaleMaxHours * 3600 : 0;
        const { usable, stale } = isCacheUsable(cached, { staleMaxSeconds });
        // A cached capture that only rendered a shell is treated stale so it is
        // re-fetched once — BUT only when a live refetch is possible. In
        // cache-only mode there is no live path, so we still serve the shell row
        // (labeled) rather than falling through to a cache_miss. The refetch is
        // served + cached by the fresh path below, which never re-consults the
        // cache → exactly one refetch, no loop.
        const shellCached = cached.contentCompleteness?.level === 'shell';
        const shellStale = shellCached && mode !== 'cache';
        // fork: a near-empty error page cached earlier is no answer; read it again.
        const cachedError = emptyErrorPage(cached.httpStatus, cached.markdown);
        if (usable && cachedError && mode === 'cache') return cachedError;
        if (usable && !shellStale && !cachedError) {
          log.info('Serving from cache', { url: input.url, stale, shellCached });
          const { out, body } = formatCachedResponse(cached, input);
          if (stale) out.stale = true;
          if (mode === 'cache' && isMangledRow(cached)) out.warning = MANGLED_ROW_WARNING; // fork
          await attachEvidence(out, input, body);
          return { ok: true, data: stampTime(out) };
        }
        if (shellStale) {
          log.info('Cached capture is a shell — refetching once', { url: input.url });
        }
      }
    }

    if (mode === 'cache') {
      return {
        ok: false,
        error: 'cache_miss',
        error_reason: `URL not in cache: ${input.url}`,
        stage: 'fetch',
        hint: 'Use mode:default to fetch live, or run search/crawl first to populate cache',
      };
    }

    const raw = await router.fetch(input.url, {
      renderJs: input.render_js ?? 'auto',
      useAuth: input.use_auth ?? false,
      headers: input.headers,
      screenshot: input.screenshot,
      actions: input.actions,
      mode,
      waitForHost: opts.waitForHost ?? true, // fork: 429
    });

    // stealth mode can return a StageError (e.g., playwright_not_installed,
    // playwright_fetch_failed). Surface it directly.
    if ('error' in raw && typeof (raw as { error?: unknown }).error === 'string') {
      const stageErr = raw as unknown as { error: string; error_reason?: string; stage?: string; hint?: string; http_status?: number; statusCode?: number; challenge_class?: FetchOutput['challenge_class']; solve_method?: FetchOutput['solve_method']; retry_after_seconds?: number };
      // A StageError carries its upstream status as `http_status` (see StageError
      // in types.ts); some raw fetch shapes use `statusCode`. Read whichever is a
      // number so a blocked_by_challenge status reaches the crawl cooldown.
      const stageStatus = typeof stageErr.http_status === 'number'
        ? stageErr.http_status
        : (typeof stageErr.statusCode === 'number' ? stageErr.statusCode : undefined);
      return {
        ok: false,
        error: stageErr.error,
        error_reason: stageErr.error_reason ?? stageErr.error,
        stage: stageErr.stage ?? 'fetch',
        // Surface the upstream status when the stage error carries one (e.g. an
        // anti-bot 403/429) so the crawl limiter can adapt pace. Never invented:
        // stage errors without a known status (SSRF/validation) stay unset.
        ...(stageStatus !== undefined ? { http_status: stageStatus } : {}),
        ...(stageErr.hint ? { hint: stageErr.hint } : {}),
        ...(stageErr.retry_after_seconds !== undefined ? { retry_after_seconds: stageErr.retry_after_seconds } : {}), // fork: 429
        // Solve-ladder provenance on a blocked_by_challenge stage error — the
        // classified challenge class + a null solve method (honest ceiling).
        ...(stageErr.challenge_class !== undefined ? { challenge_class: stageErr.challenge_class } : {}),
        ...(stageErr.solve_method !== undefined ? { solve_method: stageErr.solve_method } : {}),
      };
    }

    // Plain-text endpoints (raw.githubusercontent.com, gist raw, /robots.txt,
    // etc.) return HTTP 4xx/5xx with a short error body. We must not pass that
    // body to the extractor as if it were article content — surface the HTTP
    // failure so callers can react. HTML pages with 4xx status often still
    // render a useful error landing page (404 docs), so only escalate plain
    // text/markdown/JSON status codes here.
    const ct = raw.contentType?.toLowerCase() ?? '';
    const isMachineBody = !ct || /^(text\/plain|text\/markdown|application\/(json|xml|x-yaml))/i.test(ct)
      || detectRawBody(raw.html ?? '', raw.contentType, raw.finalUrl) !== null; // fork: every other text type
    if (raw.statusCode >= 400 && isMachineBody) return httpError(raw.statusCode, raw.html ?? '');

    const extractor = await getExtractProvider();
    // Keep the canonical extraction full-page. Section selection and char/token
    // budgets are response shaping and must never change cache or diff inputs.
    const extraction = await extractor.extract(raw.html, raw.finalUrl, {
      contentType: raw.contentType,
      pdfBuffer: raw.rawBuffer,
    });

    // fork: unless the caller asked for a picture or for actions on the page.
    const errorPage = raw.screenshot || raw.actionResults ? undefined : emptyErrorPage(raw.statusCode, extraction.markdown);
    if (errorPage) return errorPage;

    let changeResult: { changed: boolean; previousHash?: string; diffSummary?: string } | undefined;
    try {
      // Pass the upstream status code so a 200→404 transition
      // (or vice-versa) is reported as changed even when the body hash
      // happens to match — the previous implementation was status-blind.
      changeResult = detectChange(raw.finalUrl, extraction.markdown, raw.statusCode);
    } catch (err) {
      log.warn('change detection failed', { url: raw.finalUrl, error: String(err) });
    }

    // A block page that still came back as content (a bot wall served over the
    // HTTP/TLS tier, a 403 banner) keeps its markdown but is flagged so callers
    // don't have to text-sniff it.
    const blocked = detectBlockedPage(raw.statusCode, raw.html, raw.headers, {
      statusUnknown: raw.statusUnknown,
    });

    // A flagged fetch is not cached. The cache keeps neither the response
    // headers nor whether the tier reported a placeholder status, so a replay
    // could not tell it was a block page again and would serve it unflagged. The
    // next call fetches fresh instead.
    if (!blocked) {
      try {
        cacheContent(raw, extraction);
      } catch (err) {
        log.warn('failed to cache fetched content', { url: raw.finalUrl, error: String(err) });
      }
    }

    try {
      const embeddingService = getEmbeddingService();
      if (embeddingService.isAvailable()) {
        embeddingService.embedAsync(raw.finalUrl, extraction.markdown);
      }
    } catch (err) {
      log.debug('embedding hook skipped', { error: String(err) });
    }

    let freshSectionMatched: boolean | undefined;
    let sourceMarkdown = extraction.markdown;
    let responseLinks = extraction.links;
    let responseImages = extraction.images;

    if (input.section) {
      const section = extractSection(extraction.markdown, input.section, input.section_index);
      freshSectionMatched = section.matched;
      sourceMarkdown = section.matched ? section.content : '';
      if (section.matched) {
        const sectionAssets = extractLinksAndImages(sourceMarkdown);
        responseLinks = sectionAssets.links;
        responseImages = sectionAssets.images;
      } else {
        responseLinks = [];
        responseImages = [];
      }
    }

    // fork: windows are cut from the full markdown (or the section) before any budget.
    const body = makeWindowedBody(sourceMarkdown, extraction.markdown, input);

    const out: FetchOutput = {
      url: raw.finalUrl,
      title: extraction.title,
      markdown: windowText(body),
      metadata: {
        ...extraction.metadata,
        ...(freshSectionMatched !== undefined ? { section_matched: freshSectionMatched } : {}),
      },
      links: responseLinks,
      images: responseImages,
      // fork: opt-in link text and nearest heading, from the markdown the links describe.
      ...(input.include_link_text ? { link_details: linkDetailsFor(responseLinks, sourceMarkdown) } : {}),
      screenshot: raw.screenshot,
      cached: false,
      action_results: raw.actionResults,
      // Propagate the router-chosen tier name onto the public response so
      // callers can audit which path served the bytes (P2 visibility).
      fetch_method: raw.method,
      // Render-completeness label from the browser tier (absent on HTTP/TLS
      // results), so callers can distinguish a genuine page from a shell.
      ...(raw.contentCompleteness ? { content_completeness: raw.contentCompleteness } : {}),
      // Always surface the upstream status code on fresh
      // fetches so callers / cache consumers can distinguish 200 / 404 /
      // 5xx pages that may extract to a usable HTML body.
      ...(typeof raw.statusCode === 'number' ? { http_status: raw.statusCode } : {}),
      ...(raw.jsRequired ? { js_required: true } : {}),
      // The router reports a degraded-but-usable capture as a lower-tier body
      // plus a note (today: the browser engine was still installing, so the
      // HTTP shell is the best available content). Dropping the note made that
      // fallback indistinguishable from a normal 200, so the caller trusted a
      // placeholder body. Surface it verbatim; never synthesize one here.
      ...(raw.warning ? { warning: raw.warning } : {}),
      // Stable fingerprint of the FULL extracted body — computed on
      // extraction.markdown BEFORE the presentation budget clips the returned
      // `markdown`. Change-detection consumers (watch scheduler, diff) key off
      // this so a change past the truncation point is never silently missed.
      content_hash: createHash('sha256').update(extraction.markdown).digest('hex'),
      ...(changeResult?.changed ? {
        changed: true,
        previous_hash: changeResult.previousHash,
        diff_summary: changeResult.diffSummary,
      } : {}),
      // Per-site structured JSON (e.g. Reddit `comments[]`, YouTube
      // `caption_tracks[]`, Amazon `asin`/`price`). Populated by the routed
      // extractor for sites with a site-specific extractor; absent otherwise.
      // Surfacing at top level (rather than nesting under `extra`) matches
      // the existing house style for `evidence` / `screenshot`.
      ...(extraction.site_data ? { site_data: extraction.site_data } : {}),
      // Partial-success marker. When a Reddit / Amazon site
      // extractor detected an anti-bot or page-not-found body, the routed
      // extractor sets `site_data_blocked` and we surface it on the envelope
      // as `fetch_failed` so callers branch honestly. site_data is
      // intentionally absent in that case.
      ...(extraction.site_data_blocked
        ? { fetch_failed: extraction.site_data_blocked }
        : {}),
      // Solve-ladder provenance from the browser tier when a challenge was
      // detected on this fetch (e.g. a challenge the ladder cleared to content).
      // Absent on plain fetches that never hit a challenge.
      ...(raw.challenge_class !== undefined ? { challenge_class: raw.challenge_class } : {}),
      ...(raw.solve_method !== undefined ? { solve_method: raw.solve_method } : {}),
    };
    if (blocked) out.blocked = blocked;

    capAuxFields(out, input.max_content_chars);
    await attachEvidence(out, input, body);
    return { ok: true, data: stampTime(out) };
  } catch (err) {
    log.error('Fetch failed', { url: input.url, error: String(err) });
    const described = describeFetchError(err);
    return {
      ok: false,
      error: isResponseTooLarge(err) ? 'response_too_large' : 'fetch_failed',
      error_reason: described.reason,
      stage: 'fetch',
      ...(described.hint ? { hint: described.hint } : {}),
    };
  }
}
