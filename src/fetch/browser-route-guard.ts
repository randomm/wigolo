// fork: per-request policy for the browser tiers (browser-pool, playwright-tier).
//
// The browser follows redirects and resolves names by itself. On Chromium this module attaches a
// DevTools session and enables the Fetch domain at the Request stage, so every request the page
// makes (including every redirect hop, which Chromium pauses again) is seen before it is sent:
//   - http(s) request: literal policy first (loopback refused unless the asked URL names loopback;
//     private, link-local and metadata refused as in the HTTP tier). Refused => failRequest.
//   - Document (navigation or iframe): also the resolved-address check, unless the egress proxy
//     resolves (delegated mode).
//   - caller headers (options.headers) are added only to requests whose origin equals the asked
//     origin. Fetch.continueRequest's headers replace the whole list, so the request's own headers
//     are passed with the caller's merged in, and any request to another origin that carries a
//     caller header has it removed. A request needing no change is continued with no overrides.
// Responses are not paused, so downloads and response handling stay with the browser.
//
// Firefox and WebKit have no CDP. There the guard falls back to page.route (caller headers on
// same-origin requests only), and the browser-pool checks the redirect chain of the response after
// goto (assertRedirectChain). Check-only for names: Chromium resolves on its own, so a name that
// flips its record between this check and Chromium's lookup is not closed here (issue #207).

import type { CDPSession, Page, Request, Route } from 'playwright';
import { getConfig } from '../config.js';
import { guardFetchUrl, guardResolvedHost, namesLoopback } from '../watch/ssrf.js';
import { egressMode } from './egress-proxy.js';
import { playwrightProxyOption } from './proxy-credentials.js';

type Policy = { allowPrivate: boolean; refuseLoopback: boolean; askedOrigin: string | null };

function policyFor(askedUrl: string): Policy {
  // A caller that asked for a loopback or private address may reach that network; metadata and
  // 0.0.0.0 stay blocked by guardFetchUrl in every mode.
  const literalPublic = guardFetchUrl(askedUrl, 'requested URL', { allowPrivate: false }).ok;
  const internalCaller = namesLoopback(askedUrl) || !literalPublic;
  return {
    allowPrivate: internalCaller || getConfig().fetchAllowPrivate,
    refuseLoopback: !namesLoopback(askedUrl),
    askedOrigin: originOf(askedUrl),
  };
}

function originOf(url: string): string | null {
  try {
    return new URL(url).origin;
  } catch {
    return null;
  }
}

function isIpLiteral(host: string): boolean {
  return /^\d{1,3}(\.\d{1,3}){3}$/.test(host) || host.includes(':');
}

/**
 * Policy refusal for one target URL, or null when it may be requested. `dns` is set for
 * navigations (Documents) only: other requests get the literal check alone.
 */
export async function browserTargetRefusal(
  target: string,
  label: string,
  askedUrl: string,
  dns: boolean,
): Promise<string | null> {
  const p = policyFor(askedUrl);
  // A local page may load parts from a private address, but a navigation there needs the setting.
  const allowPrivate = dns ? getConfig().fetchAllowPrivate : p.allowPrivate;
  const literal = guardFetchUrl(target, label, { allowPrivate, refuseLoopback: p.refuseLoopback });
  if (!literal.ok) return `${literal.reason}. ${literal.hint}`;
  if (!dns || egressMode().kind === 'delegated') return null;
  const host = literal.url.hostname;
  if (isIpLiteral(host)) return null;
  const resolved = await guardResolvedHost(host, label, { allowPrivate, refuseLoopback: p.refuseLoopback });
  return resolved.ok ? null : `${resolved.reason}. ${resolved.hint}`;
}

/** Check the page's landing URL after the capture (scripts may have navigated it). Throws on refusal. */
export async function assertLandedTarget(landed: string, askedUrl: string): Promise<void> {
  if (landed === askedUrl) return;
  const refusal = await browserTargetRefusal(landed, 'redirect target', askedUrl, true);
  if (refusal) throw new Error(refusal);
}

/** The redirect chain of a response, checked hop by hop (used where the guard cannot see hops). */
export async function assertRedirectChain(
  response: { request(): ReqLike },
  askedUrl: string,
): Promise<void> {
  let req: ReqLike | null = response.request();
  while (req) {
    const refusal = await browserTargetRefusal(req.url(), 'redirect hop', askedUrl, true);
    if (refusal) throw new Error(refusal);
    req = req.redirectedFrom();
  }
}

type ReqLike = { url(): string; redirectedFrom(): ReqLike | null };

/** What installBrowserRouteGuard hands back: `mode` says which mechanism is active. */
export interface BrowserGuard {
  readonly mode: 'cdp' | 'route';
  dispose(): Promise<void>;
}

/** Header names compared case-insensitively. */
function withoutNames(headers: Record<string, string>, names: string[]): Record<string, string> {
  return Object.fromEntries(Object.entries(headers).filter(([n]) => !names.includes(n.toLowerCase())));
}

/** Request headers with the caller's merged in: a caller header replaces any same-named header. */
function mergeHeaders(own: Record<string, string>, caller: Record<string, string>): Array<{ name: string; value: string }> {
  const names = Object.keys(caller).map((n) => n.toLowerCase());
  const out = Object.entries(withoutNames(own, names)).map(([name, value]) => ({ name, value }));
  for (const [name, value] of Object.entries(caller)) out.push({ name, value });
  return out;
}

interface PausedEvent {
  requestId: string;
  request: { url: string; headers: Record<string, string> };
  resourceType?: string;
}

/** The configured proxy's credentials, as the browser was launched with them (undefined when none). */
export function configuredProxyAuth(): { username: string; password: string } | undefined {
  const cfg = getConfig();
  const opt = playwrightProxyOption(cfg.proxyUrl, cfg.useProxy);
  return opt?.username ? { username: opt.username, password: opt.password ?? '' } : undefined;
}

/**
 * Install the request policy on a page. Returns null when the page cannot carry one (unit-test fakes
 * with no context or CDP support), so the caller proceeds without it, as it always did for fakes.
 * Call before page.goto; call dispose() in the page's cleanup.
 */
export async function installBrowserRouteGuard(
  page: Page,
  askedUrl: string,
  headers?: Record<string, string>,
  proxyAuth?: { username: string; password: string },
): Promise<BrowserGuard | null> {
  const ctx = typeof page.context === 'function' ? page.context() : null;
  if (!ctx || typeof ctx.newCDPSession !== 'function') return null;

  let session: CDPSession;
  try {
    session = await ctx.newCDPSession(page);
  } catch {
    // Firefox and WebKit: no CDP. Route interception is the only hook they offer.
    return installRouteFallback(page, askedUrl, headers);
  }
  if (typeof session.send !== 'function') return null;

  const policy = policyFor(askedUrl);
  const callerNames = headers ? Object.keys(headers).map((n) => n.toLowerCase()) : [];
  const respond = async (requestId: string, method: 'continueRequest' | 'failRequest', extra: object) => {
    await session.send(`Fetch.${method}`, { requestId, ...extra }).catch(() => {});
  };

  const onPaused = async (ev: PausedEvent): Promise<void> => {
    try {
      const url = ev.request.url;
      if (!/^https?:/i.test(url)) return void (await respond(ev.requestId, 'continueRequest', {}));
      const document = ev.resourceType === 'Document';
      const refusal = await browserTargetRefusal(url, document ? 'navigation target' : 'subresource', askedUrl, document);
      if (refusal) return void (await respond(ev.requestId, 'failRequest', { errorReason: 'BlockedByClient' }));
      if (headers && callerNames.length > 0) {
        if (policy.askedOrigin !== null && originOf(url) === policy.askedOrigin) {
          return void (await respond(ev.requestId, 'continueRequest', { headers: mergeHeaders(ev.request.headers, headers) }));
        }
        // Another origin: no caller header may go there, including one a redirect carried over.
        const own = ev.request.headers;
        if (callerNames.some((n) => Object.keys(own).some((k) => k.toLowerCase() === n))) {
          return void (await respond(ev.requestId, 'continueRequest', {
            headers: Object.entries(withoutNames(own, callerNames)).map(([name, value]) => ({ name, value })),
          }));
        }
      }
      return void (await respond(ev.requestId, 'continueRequest', {}));
    } catch {
      // Never let a request through unchecked after an error in the handler.
      await respond(ev.requestId, 'failRequest', { errorReason: 'BlockedByClient' });
    }
  };
  const listener = (ev: PausedEvent) => {
    void onPaused(ev);
  };

  // Once Fetch is on, the proxy's 407 is a Fetch.authRequired event that must be answered, or the
  // request stalls. Proxy challenges get the configured proxy credentials; anything else is cancelled.
  const onAuth = (ev: { requestId: string; authChallenge?: { source?: string } }) => {
    const answer: { response: 'ProvideCredentials' | 'CancelAuth'; username?: string; password?: string } =
      proxyAuth && ev.authChallenge?.source === 'Proxy'
        ? { response: 'ProvideCredentials', username: proxyAuth.username, password: proxyAuth.password }
        : { response: 'CancelAuth' };
    void session.send('Fetch.continueWithAuth', { requestId: ev.requestId, authChallengeResponse: answer }).catch(() => {});
  };
  session.on('Fetch.requestPaused', listener);
  session.on('Fetch.authRequired', onAuth);
  await session.send('Fetch.enable', {
    handleAuthRequests: true,
    patterns: [{ urlPattern: '*', requestStage: 'Request' }],
  });
  let disposed = false;
  return {
    mode: 'cdp',
    dispose: async () => {
      if (disposed) return;
      disposed = true;
      session.off('Fetch.requestPaused', listener);
      session.off('Fetch.authRequired', onAuth);
      // Not awaited: the page is closed right after this, which ends the session too, and a crashed
      // page may never answer. Detaching also turns the interception off.
      void session.detach().catch(() => {});
    },
  };
}

/**
 * Firefox and WebKit: page.route, for caller headers only. Without headers nothing is installed; the
 * redirect chain is then checked from the response after goto (see assertRedirectChain).
 */
async function installRouteFallback(
  page: Page,
  askedUrl: string,
  headers: Record<string, string> | undefined,
): Promise<BrowserGuard | null> {
  if (!headers || Object.keys(headers).length === 0 || typeof page.route !== 'function') return null;
  const asked = originOf(askedUrl);
  const handler = async (route: Route, request: Request): Promise<void> => {
    try {
      if (asked !== null && originOf(request.url()) === asked) {
        return void (await route.continue({ headers: { ...request.headers(), ...headers } }));
      }
      return void (await route.fallback());
    } catch {
      await route.fallback().catch(() => {});
    }
  };
  await page.route('**/*', handler);
  return {
    mode: 'route',
    dispose: async () => {
      await page.unroute('**/*', handler).catch(() => {});
    },
  };
}
