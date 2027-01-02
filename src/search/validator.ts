import { getConfig } from '../config.js';
import type { Dispatcher } from 'undici';
import { createLogger } from '../logger.js';
import { guardFetchUrl, guardResolvedHost, namesLoopback } from '../watch/ssrf.js'; // fork: loopback
import { createPinnedAgent } from '../fetch/pinned-dispatcher.js';
import { egressFetchInit, egressMode, proxyRefusal } from '../fetch/egress-proxy.js'; // fork: search links must use fetch-tier egress policy

const log = createLogger('search');
const MAX_REDIRECT_HOPS = 5;

async function validateLink(url: string, timeoutMs: number, allowPrivate: boolean): Promise<boolean> {
  const agents: Dispatcher[] = [];
  try {
    return await followLink(url, timeoutMs, allowPrivate, agents);
  } finally {
    for (const agent of agents) void agent.close().catch(() => {});
  }
}

async function followLink(
  url: string,
  timeoutMs: number,
  allowPrivate: boolean,
  agents: Dispatcher[],
): Promise<boolean> {
  const egress = egressMode();
  if (egress.kind === 'misconfigured') return false;

  const signal = AbortSignal.timeout(timeoutMs);
  let current = url;
  const refuseLoopback = !namesLoopback(url); // fork: loopback only when the probed URL names it
  if (!guardFetchUrl(current, 'target url', { allowPrivate, refuseLoopback }).ok) return false;
  const seen = new Set<string>();

  for (let hop = 0; hop <= MAX_REDIRECT_HOPS; hop++) {
    if (seen.has(current)) return false;
    seen.add(current);

    // Delegation leaves name resolution to the proxy; direct hops need the
    // same resolved-address check as the PDF probe before connecting.
    let pinned: Dispatcher | undefined;
    if (egress.kind !== 'delegated') {
      const rhost = new URL(current).hostname;
      const isIpLiteral = /^\d{1,3}(\.\d{1,3}){3}$/.test(rhost) || rhost.includes(':');
      if (!isIpLiteral) {
        const resolved = await guardResolvedHost(rhost, 'target url', { allowPrivate, refuseLoopback });
        if (!resolved.ok || !resolved.addresses?.length) return false;
        // Connect to the checked address; a second lookup could answer differently.
        pinned = createPinnedAgent(rhost, resolved.addresses);
        agents.push(pinned);
      }
    }

    const response = await fetch(current, {
      method: 'HEAD',
      redirect: 'manual',
      signal,
      ...(pinned ? { dispatcher: pinned } : egressFetchInit(egress)),
    } as RequestInit); // fork: delegated search validation must use the explicit proxy dispatcher
    if (egress.kind === 'delegated' && proxyRefusal(response, current)) {
      try { await response.arrayBuffer(); } catch { /* drain */ }
      return false;
    }

    if (response.status >= 300 && response.status < 400) {
      const location = response.headers.get('location');
      if (!location) return response.status < 400;
      try { await response.arrayBuffer(); } catch { /* drain */ }
      current = new URL(location, current).toString();
      if (!guardFetchUrl(current, 'redirect location', { allowPrivate, refuseLoopback }).ok) return false;
      continue;
    }
    return response.status < 400;
  }
  return false;
}

export async function validateLinks<T extends { url: string }>(
  results: T[],
  options?: { maxConcurrent?: number },
): Promise<T[]> {
  const config = getConfig();

  if (!config.validateLinks) return results;

  const maxConcurrent = options?.maxConcurrent ?? 5;
  const timeoutMs = config.validateTimeoutMs;
  const valid: T[] = [];

  for (let i = 0; i < results.length; i += maxConcurrent) {
    const batch = results.slice(i, i + maxConcurrent);
    const checks = batch.map(async (result): Promise<{ result: T; ok: boolean }> => {
      try {
        const ok = await validateLink(result.url, timeoutMs, config.fetchAllowPrivate);
        return { result, ok };
      } catch {
        log.debug('link validation failed', { url: result.url });
        return { result, ok: false };
      }
    });

    const batchResults = await Promise.all(checks);
    for (const { result, ok } of batchResults) {
      if (ok) valid.push(result);
    }
  }

  return valid;
}
