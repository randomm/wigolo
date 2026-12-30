// fork: what an agent should do about a search that returned nothing. Without
// it agents reword and resend, which keeps blocked engines blocked.

import type { EngineTelemetry, SearchInput, SearchOutput } from '../types.js';

const BLOCKED: Partial<Record<NonNullable<EngineTelemetry['reason']>, string>> = {
  challenge: 'is blocking us',
  'rate-limit': 'is rate-limiting us',
  timeout: 'is resting after repeated timeouts',
};

function duration(ms: number): string {
  return ms < 90_000 ? `${Math.max(1, Math.ceil(ms / 1000))} s` : `${Math.round(ms / 60_000)} min`;
}

function describeEngines(data: SearchOutput): { lines: string[]; retryMs?: number; blocked: boolean } {
  const lines: string[] = [];
  let blocked = false;
  const waits: number[] = [];
  for (const t of data.engine_telemetry ?? []) {
    if (t.outcome !== 'skipped' || t.reason === 'not_needed') continue;
    const left = t.cooldown_remaining_ms ?? 0;
    if (left > 0) waits.push(left);
    if (t.reason !== 'paced') blocked = true;
    const about = left > 0 ? ` (about ${duration(left)} left)` : '';
    lines.push(t.reason === 'paced'
      ? `${t.name} was held back to stay under its limit${about}`
      : `${t.name} ${(t.reason && BLOCKED[t.reason]) ?? 'is resting after repeated errors'}${about}`);
  }
  for (const w of data.engine_warnings ?? []) {
    if (w.code === 'off_query') {
      lines.push(`${w.engine} only returned unrelated pages`);
      continue;
    }
    if (w.code !== 'needs_key') blocked = true;
    lines.push(`${w.engine}: ${w.message ?? w.code}`);
  }
  return { lines, blocked, ...(waits.length > 0 ? { retryMs: Math.min(...waits) } : {}) };
}

function onPath(url: string, target: string): boolean {
  try {
    const u = new URL(url);
    const [host, ...rest] = target.toLowerCase().split('/');
    const onHost = u.hostname === host || u.hostname.endsWith(`.${host}`);
    const path = decodeURIComponent(u.pathname).toLowerCase();
    const prefix = `/${rest.join('/')}`;
    return onHost && (path === prefix || path.startsWith(`${prefix}/`));
  } catch {
    return false;
  }
}

const join = (...parts: (string | undefined)[]): string => parts.filter(Boolean).join(' ');

/** Adds advice to a search with no results, or whose results miss the path the
 * caller named. Anything else is returned as it came. */
export function adviseSearch(
  data: SearchOutput,
  filters: Pick<SearchInput, 'include_domains' | 'exact_match' | 'from_date' | 'to_date' | 'time_range'>,
  paths: string[] = [],
): SearchOutput {
  if (data.results.length > 0) {
    if (paths.length === 0 || data.results.some((r) => paths.some((p) => onPath(r.url, p)))) return data;
    return {
      ...data,
      notice: join(data.notice, `No result is under ${paths.join(' or ')}; these are other pages on the same site.`),
    };
  }

  const sites = filters.include_domains?.length ? filters.include_domains.join(' or ') : undefined;
  if (data.status !== 'failed') {
    // A cache-only miss asked no engine, so it says nothing about the site.
    if (!sites || data.ranking_path === 'cache') return data;
    const also = [
      filters.exact_match && 'exact_match',
      (filters.from_date || filters.to_date || filters.time_range) && 'the date range',
    ].filter(Boolean).join(' and ');
    return {
      ...data,
      warning: join(
        `No results from ${sites}${also && ` with ${also}`}; pages from other sites were left out.`,
        'Fetch a page on that site directly, use fewer words, or drop the site filter to search everywhere.',
        data.warning,
      ),
    };
  }

  const { lines, retryMs, blocked } = describeEngines(data);
  if (data.reason === 'off_query' && !blocked) {
    return {
      ...data,
      next_step: join(
        'The engines only returned unrelated pages, so they were dropped.',
        'Use more specific words (names, versions, error text), or fetch a likely page directly.',
      ),
    };
  }

  const { status, reason, ...rest } = data;
  // Ahead of the telemetry, where a reader that skims still finds it.
  return {
    status,
    reason,
    next_step: join(
      `The search could not be completed${sites ? ` for ${sites}` : ''}; this does not mean that nothing exists.`,
      lines.length > 0 ? `Engines: ${lines.join('; ')}.` : undefined,
      blocked
        ? 'Rewording the query is unlikely to help while engines are blocked.'
        : 'More specific words (names, versions, error text) may help.',
      `Fetch a likely page directly (official site, docs, repository)${retryMs !== undefined ? `, or search again in about ${duration(retryMs)}` : ', or search again in a few minutes'}.`,
    ),
    ...(retryMs !== undefined ? { retry_after_seconds: Math.ceil(retryMs / 1000) } : {}),
    ...rest,
  };
}
