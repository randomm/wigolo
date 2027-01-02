import { getConfig } from '../config.js';
import { createLogger } from '../logger.js';
import { anySignal } from '../util/abort.js';
import { shutdownSignal } from '../util/shutdown.js';
import { guardFetchUrl, guardResolvedHost, namesLoopback } from '../watch/ssrf.js'; // fork: loopback
import { createPinnedAgent } from './pinned-dispatcher.js';
import { shouldProxyHop } from './proxy-dispatcher.js';
import { readCapped } from './read-capped.js';
import { headersForHop, shouldStripCredentialsOnRedirect, stripCredentialHeaders } from './redirect-headers.js'; // fork: caller headers per origin
import { egressMode, egressMisconfiguredMessage, egressProxyDispatcher, proxyRefusal } from './egress-proxy.js'; // fork: egress-proxy-ssrf
import type { Dispatcher } from 'undici';

export { isCredentialHeader } from './redirect-headers.js';

export interface HttpFetchOptions {
  headers?: Record<string, string>;
  timeoutMs?: number;
  conditionalHeaders?: {
    ifNoneMatch?: string;
    ifModifiedSince?: string;
  };
  signal?: AbortSignal;
  /**
   * Whether private/LAN redirect targets are permitted. Defaults to the
   * resolved `WIGOLO_FETCH_ALLOW_PRIVATE` config so the redirect re-guard uses
   * the same policy the input URL was guarded under. Link-local / metadata
   * targets stay blocked regardless.
   */
  allowPrivate?: boolean;
}

export interface HttpFetchResult {
  url: string;
  finalUrl: string;
  html: string;
  contentType: string;
  statusCode: number;
  headers: Record<string, string>;
  rawBuffer?: Buffer;
}

// The leading bytes of every PDF file. Used to recognise a PDF that a server
// served with a generic/absent content-type so the byte tier buffers it.
const PDF_MAGIC = '%PDF-';

// Same decoding `response.text()` does (UTF-8, BOM stripped).
const UTF8 = new TextDecoder();

function bufferLooksLikePdf(buf: Buffer): boolean {
  return buf.length >= PDF_MAGIC.length && buf.subarray(0, PDF_MAGIC.length).toString('latin1') === PDF_MAGIC;
}

// fork: a 429 is returned with its headers, not retried: the router reads
// Retry-After and decides whether to wait.
const RETRYABLE_STATUSES = new Set([502, 503]);
const RETRYABLE_ERROR_CODES = new Set(['ECONNRESET', 'ETIMEDOUT', 'ECONNREFUSED']);
const REDIRECT_STATUSES = new Set([301, 302, 307, 308]);

const DEFAULT_USER_AGENTS = [
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/125.0.0.0 Safari/537.36',
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/125.0.0.0 Safari/537.36',
  'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/125.0.0.0 Safari/537.36',
];

// fork: Wikimedia's robot policy asks automated clients to say who they are, and
// its servers answer a browser's name from us with a 429.
const WIKIMEDIA_HOST =
  /(?:^|\.)(?:wikipedia|wikimedia|wiktionary|wikidata|wikibooks|wikiquote|wikisource|wikinews|wikiversity|wikivoyage|mediawiki)\.org$/;
const HONEST_USER_AGENT = 'wigolo/0.1 (https://github.com/KnockOutEZ/wigolo)';

function getRotatingUserAgent(config: { userAgent?: string | null }, url: string): string {
  if (config.userAgent) return config.userAgent;
  if (WIKIMEDIA_HOST.test(new URL(url).hostname)) return HONEST_USER_AGENT;
  return DEFAULT_USER_AGENTS[Math.floor(Math.random() * DEFAULT_USER_AGENTS.length)];
}

function isRetryableError(err: unknown): boolean {
  if (err instanceof Error) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code && RETRYABLE_ERROR_CODES.has(code)) return true;
    // AbortSignal timeout throws DOMException with name TimeoutError
    if (err.name === 'TimeoutError') return true;
  }
  return false;
}

function backoffMs(attempt: number): number {
  return 500 * Math.pow(2, attempt) + Math.random() * 500;
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(signal.reason);
    const t = setTimeout(resolve, ms);
    signal?.addEventListener('abort', () => { clearTimeout(t); reject(signal.reason); }, { once: true });
  });
}

export async function httpFetch(url: string, options: HttpFetchOptions = {}): Promise<HttpFetchResult> {
  // A server shutdown cancels every request, including retries and redirects.
  const scope = anySignal(options.signal ? [options.signal, shutdownSignal()] : [shutdownSignal()]);
  try {
    return await fetchWithRetries(url, { ...options, signal: scope.signal });
  } finally {
    scope.cleanup();
  }
}

async function fetchWithRetries(url: string, options: HttpFetchOptions): Promise<HttpFetchResult> {
  const config = getConfig();
  const logger = createLogger('fetch');
  const maxRetries = config.fetchMaxRetries;
  const timeoutMs = options.timeoutMs ?? config.fetchTimeoutMs;
  const maxRedirects = config.maxRedirects;
  const allowPrivate = options.allowPrivate ?? config.fetchAllowPrivate;
  const external = options.signal;

  let lastError: unknown;

  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    if (external?.aborted) throw external.reason;

    if (attempt > 0) {
      const delay = backoffMs(attempt - 1);
      logger.debug('retrying after backoff', { attempt, delayMs: delay, url });
      await sleep(delay, external);
    }

    try {
      const result = await fetchWithRedirects(url, options, timeoutMs, maxRedirects, allowPrivate, logger);
      return result;
    } catch (err) {
      if (external?.aborted) throw external.reason;

      lastError = err;

      if (err instanceof HttpFetchError && !err.retryable) {
        throw err;
      }

      const retryable = err instanceof HttpFetchError ? err.retryable : isRetryableError(err);

      if (!retryable || attempt >= maxRetries) {
        throw err;
      }

      logger.warn('fetch failed, will retry', {
        attempt,
        url,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  throw lastError;
}

class HttpFetchError extends Error {
  constructor(message: string, public readonly retryable: boolean) {
    super(message);
    this.name = 'HttpFetchError';
  }
}

/**
 * Drive one fetch to completion, following redirects manually so every hop can be re-guarded.
 *
 * `redirect: 'manual'` is deliberate: an automatic redirect would connect to the next host without
 * the SSRF checks below ever seeing it. Each hop therefore re-runs the literal-URL guard, the
 * resolved-IP guard, and — since #207 — pins the socket to the addresses that guard just cleared,
 * so the connection cannot be re-resolved onto a different address after validation.
 *
 * The response body is fully consumed here (text, or buffered for PDFs), which is what makes it
 * safe to close the per-hop dispatchers in the `finally`.
 */
async function fetchWithRedirects(
  originalUrl: string,
  options: HttpFetchOptions,
  timeoutMs: number,
  maxRedirects: number,
  allowPrivate: boolean,
  logger: ReturnType<typeof createLogger>,
): Promise<HttpFetchResult> {
  const visited = new Set<string>();
  let currentUrl = originalUrl;
  // fork: loopback is reachable only when the URL the caller asked for names it.
  const refuseLoopback = !namesLoopback(originalUrl);
  let redirectCount = 0;
  // Once a redirect strips credentials, later hops reuse this filtered set.
  let hopHeaders: Record<string, string> = { ...options.headers };
  // Every Agent created across the redirect chain, kept only so the finally below can close them
  // once the body has been consumed. An Agent left open is a socket leak, and the body is read
  // inside this function, so closing on the way out is safe.
  const agents: Dispatcher[] = [];
  // fork: egress-proxy-ssrf — one egress decision per call. A misconfigured delegation refuses
  // before any DNS lookup or socket. The shared ProxyAgent is NEVER pushed into `agents`: the
  // finally destroys those, and destroying the shared one would abort other requests. It is looked
  // up per hop, because the shared agent may be retired between hops.
  const egress = egressMode();
  if (egress.kind === 'misconfigured') throw new HttpFetchError(egressMisconfiguredMessage(egress), false);

  try {
  while (true) {
    // Per HOP, not per request: an IP-literal hop takes no pin, and leaving the previous hop's
    // Agent in scope would send that request through a dispatcher built for a different host.
    let pinnedAgent: Dispatcher | undefined;
    let hopIsIpLiteral = false; // fork: egress-proxy-ssrf
    // fork: egress-proxy-ssrf — per-hop proxy decision. Delegation proxies EVERY hop: the
    // fork contract ignores NO_PROXY and routes IP-literal hops through the proxy, so the
    // explicit ProxyAgent must win over the global EnvHttpProxyAgent. Non-delegated mode
    // defers to upstream's per-hop decision (which honours NO_PROXY).
    const viaProxy = shouldProxyHop(currentUrl);
    const proxied = egress.kind === 'delegated' || viaProxy;
    if (visited.has(currentUrl)) {
      throw new HttpFetchError(`Redirect loop detected at ${currentUrl}`, false);
    }
    visited.add(currentUrl);

    logger.debug('fetching', { url: currentUrl, attempt: redirectCount });

    // Fetch-time SSRF re-check. `guardFetchUrl` (applied on input + each redirect
    // Location) only validates the LITERAL host, so a public hostname whose DNS
    // record points at a blocked address (cloud metadata / RFC-1918 / loopback in
    // serve mode) passes it and is only caught here, before we connect. Skip literal
    // IPs — already validated. Same allowPrivate policy as the literal guard.
    {
      const rhost = new URL(currentUrl).hostname;
      // Proxy and pin are mutually exclusive for a hop, and the proxy decision is per hop: a
      // per-request pinned Agent overrides the global dispatcher (so honouring the pin would drop
      // the proxy), while hops the proxy agent sends direct still need pinning and the
      // fail-closed check because nothing else resolves their name.

      const isIpLiteral = /^\d{1,3}(\.\d{1,3}){3}$/.test(rhost) || rhost.includes(':');
      hopIsIpLiteral = isIpLiteral; // fork: egress-proxy-ssrf
      if (!isIpLiteral) {
        const resolved = await guardResolvedHost(rhost, 'target url', {
          allowPrivate,
          refuseLoopback, // fork: loopback
        });
        if (!resolved.ok) {
          throw new HttpFetchError(resolved.reason, false);
        }
        // FAIL CLOSED. `guardResolvedHost` reports ok with no addresses when the host did not
        // resolve, and the old reasoning was that there is then no IP to connect to. That holds
        // only if both lookups get the same answer. They are two separate queries, so an attacker
        // who controls the authority can answer the validation query with NXDOMAIN or an empty
        // set and the connect query with a private address — which would sail through here
        // unpinned and reinstate the rebinding path this change exists to close.
        //
        // Not retryable: DNS failures never were (EAI_AGAIN/ENOTFOUND aren't in the retry set),
        // and dead hostnames are common at crawl scale, so retrying would only add backoff.
        // fork: egress-proxy-ssrf — `proxied` (not `viaProxy`): delegated mode skips pin and the
        // fail-close on EVERY hop, because the proxy resolves — there is no second lookup to race.
        if (!resolved.addresses?.length) {
          // Behind a proxy the proxy resolves the name, so a local answer can legitimately be
          // missing and pinning cannot apply. Fail closed only on the direct path.
          if (!proxied) {
            throw new HttpFetchError(
              `Could not resolve ${rhost} to a validated address; refusing to connect without pinning`,
              false,
            );
          }
          logger.debug('no local resolution; leaving name resolution to the proxy', {
            host: rhost,
          });
        } else if (proxied) {
          // Explicit choice: the proxy resolves the name, so the validated address set cannot be
          // pinned onto the socket. The validation above still ran, so a host that resolved to a
          // blocked address was rejected before reaching this point.
          logger.debug('proxy active; skipping connection pinning', { host: rhost });
        } else {
          // PIN the socket to what we just validated. Without this the connection resolves DNS a
          // second time, and an attacker controlling the resolver can answer with a public IP for
          // the check above and a private one for the connect (DNS rebinding). Pinning removes the
          // second resolution, so there is no window to race. Literal IPs need no pinning — there
          // is no name to re-resolve.
          pinnedAgent = createPinnedAgent(rhost, resolved.addresses);
          agents.push(pinnedAgent);
        }
      }
    }
    // fork: egress-proxy-ssrf — invariant: a hostname hop is pinned or proxied, never neither.
    // Catches a rebase that drops one of the branches above.
    if (!hopIsIpLiteral && !pinnedAgent && !proxied) {
      throw new HttpFetchError('internal: unpinned, unproxied hostname hop refused', false);
    }
    // fork: egress-proxy-ssrf — delegated mode proxies IP-literal hops too, so NO_PROXY can never
    // send a loopback literal direct.
    const dispatcher = egress.kind === 'delegated' ? egressProxyDispatcher(egress) : pinnedAgent; // fork: egress-proxy-ssrf

    const timeout = AbortSignal.timeout(timeoutMs);
    const combined = options.signal
      ? anySignal([options.signal, timeout])
      : { signal: timeout, cleanup: () => {} };
    const signal = combined.signal;

    // The signal stays attached until this hop is done, body read included: a
    // site that sends headers and then stalls must still time out or be cancelled.
    try {
    let response: Response;
    try {
      const ua = getRotatingUserAgent(getConfig(), currentUrl);
      const mergedHeaders: Record<string, string> = { 'User-Agent': ua, ...hopHeaders };
      // Conditional GET: inject If-None-Match / If-Modified-Since so the
      // server can return 304 + no body when the resource hasn't changed.
      // Callers (eg. etag-incremental crawl) wire these from the persisted
      // crawl_etags row for the URL.
      if (options.conditionalHeaders?.ifNoneMatch) {
        mergedHeaders['If-None-Match'] = options.conditionalHeaders.ifNoneMatch;
      }
      if (options.conditionalHeaders?.ifModifiedSince) {
        mergedHeaders['If-Modified-Since'] = options.conditionalHeaders.ifModifiedSince;
      }
      response = await fetch(currentUrl, {
        headers: mergedHeaders,
        redirect: 'manual',
        signal,
        // `dispatcher` is undici's extension to RequestInit; Node's global fetch honours it but
        // the DOM typings do not declare it, hence the cast.
        ...(dispatcher ? ({ dispatcher } as Record<string, unknown>) : {}), // fork: egress-proxy-ssrf
      });
    } catch (err) {
      // fork: egress-proxy-ssrf — a refused CONNECT / 407 is a policy answer, not a flaky network.
      if (proxied) {
        const r = proxyRefusal(err, currentUrl);
        if (r) {
          throw new HttpFetchError(
            `egress proxy refused ${new URL(currentUrl).host} (proxy status ${r.status}, ${r.detail}); resolved-IP SSRF policy is enforced by the proxy`,
            false,
          );
        }
      }
      const isTimeout = err instanceof Error && err.name === 'TimeoutError';
      const isConnErr = err instanceof Error && RETRYABLE_ERROR_CODES.has((err as NodeJS.ErrnoException).code ?? '');
      const retryable = isTimeout || isConnErr;
      throw Object.assign(err instanceof Error ? err : new Error(String(err)), { retryable });
    }

    // fork: egress-proxy-ssrf — BEFORE the 304 / redirect / RETRYABLE_STATUSES branches, so a squid
    // 403/503 page is never returned as content, followed as a redirect, or retried (503 is in
    // RETRYABLE_STATUSES).
    if (proxied) {
      const r = proxyRefusal(response, currentUrl);
      if (r) {
        try { await response.body?.cancel(); } catch { /* already closed */ }
        throw new HttpFetchError(`egress proxy refused ${new URL(currentUrl).host} (proxy status ${r.status}, ${r.detail})`, false);
      }
    }

    if (response.status === 304) {
      const headers: Record<string, string> = {};
      response.headers.forEach((value, key) => {
        headers[key] = value;
      });
      // Drain so the connection can be released; ignore the (empty) body.
      try { await response.arrayBuffer(); } catch { /* */ }
      return {
        url: originalUrl,
        finalUrl: currentUrl,
        html: '',
        contentType: response.headers.get('content-type') ?? '',
        statusCode: 304,
        headers,
      };
    }

    if (REDIRECT_STATUSES.has(response.status)) {
      // Let go of the body before doing anything else with this hop. We never read a redirect
      // body, and an unread one keeps the request in flight, which stalls the Agent cleanup in
      // the `finally` for a full timeoutMs. Placed above the error branches too, so the
      // no-location and too-many-redirects throws release it as well.
      try {
        await response.body?.cancel();
      } catch {
        /* already closed, or never had a body */
      }
      const location = response.headers.get('location');
      if (!location) {
        throw new HttpFetchError(`Redirect with no location header at ${currentUrl}`, false);
      }

      redirectCount++;
      if (redirectCount > maxRedirects) {
        throw new HttpFetchError(`Too many redirects (>${maxRedirects}) from ${originalUrl}`, false);
      }

      // Resolve relative redirects and filter credentials before the next hop.
      const nextUrl = new URL(location, currentUrl).toString();
      if (shouldStripCredentialsOnRedirect(currentUrl, nextUrl)) {
        hopHeaders = stripCredentialHeaders(hopHeaders) ?? {};
      }
      hopHeaders = headersForHop(originalUrl, nextUrl, hopHeaders) ?? {}; // fork: caller headers stay on the asked origin
      currentUrl = nextUrl;

      // SSRF re-guard on EVERY resolved redirect target — a public URL must
      // not be able to 302 the fetch onto a private/LAN host or a cloud
      // metadata endpoint. Same policy the input URL was guarded under.
      const redirectGuard = guardFetchUrl(currentUrl, 'redirect location', { allowPrivate, refuseLoopback }); // fork: loopback
      if (!redirectGuard.ok) {
        throw new HttpFetchError(
          `Redirect blocked: ${redirectGuard.reason}. ${redirectGuard.hint}`,
          false,
        );
      }
      continue;
    }

    if (RETRYABLE_STATUSES.has(response.status)) {
      // Same reasoning as the redirect branch: this throws without reading the body.
      try {
        await response.body?.cancel();
      } catch {
        /* already closed, or never had a body */
      }
      throw new HttpFetchError(`HTTP ${response.status} from ${currentUrl}`, true);
    }

    const contentType = response.headers.get('content-type') ?? '';
    const headers: Record<string, string> = {};
    response.headers.forEach((value, key) => {
      headers[key] = value;
    });

    const declaredPdf = contentType.includes('application/pdf');
    // An ambiguous content-type (generic binary or none) may still be a PDF
    // served without the right header. Sniff the body's magic bytes so those
    // are buffered like a declared PDF instead of being decoded to garbage
    // text. HTML/JSON/text/xml responses are never sniffed — they decode as
    // before with no extra buffering.
    const ambiguousType = contentType === '' || contentType.includes('application/octet-stream');
    let html: string;
    let rawBuffer: Buffer | undefined;
    // Normalised so a magic-bytes PDF is reported as application/pdf to the
    // extractor (which keys PDF handling on the content-type).
    let effectiveContentType = contentType;

    // Every body read is bounded by WIGOLO_MAX_RESPONSE_BYTES so one huge
    // response can't be buffered whole (ERR_STRING_TOO_LONG / OOM).
    const body = await readCapped(response, getConfig().maxResponseBytes, {
      contentLength: response.headers.get('content-length'),
      url: currentUrl,
    });
    if (declaredPdf) {
      rawBuffer = body;
      html = '';
    } else if (ambiguousType && bufferLooksLikePdf(body)) {
      rawBuffer = body;
      html = '';
      effectiveContentType = 'application/pdf';
    } else {
      html = UTF8.decode(body);
    }

    return {
      url: originalUrl,
      finalUrl: currentUrl,
      html,
      contentType: effectiveContentType,
      statusCode: response.status,
      headers,
      rawBuffer,
    };
    } finally {
      combined.cleanup();
    }
  }
  } finally {
    for (const a of agents) {
      try {
        // destroy(), not close(): close() waits for in-flight requests, so a body we failed to
        // release anywhere above would stall this cleanup for a full timeoutMs. By the time we
        // reach here the body has either been read in full or deliberately cancelled, so there is
        // nothing left worth waiting for, and this way a missed path cannot cost latency.
        await a.destroy();
      } catch {
        /* tearing down a pool must never mask the real result */
      }
    }
  }
}
