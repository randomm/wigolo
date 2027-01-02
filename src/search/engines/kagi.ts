import type { SearchEngine, SearchEngineOptions, RawSearchResult } from '../../types.js';
import { createLogger } from '../../logger.js';
import { getConfig } from '../../config.js';
import { engineHttpError, engineJson } from '../core/engine-base.js';
import {
  paidUsage,
  refundPaidRequest,
  reservePaidRequest,
} from '../../cache/paid-usage.js';

const log = createLogger('search');

export const KAGI_REQUEST_MICROUSD = 12_000;

const MEMORY_TTL_MS = 60_000;
const MEMORY_MAX_ENTRIES = 100;
const AUTH_REST_MS = 15 * 60_000;
const RATE_LIMIT_REST_MS = 5 * 60_000;
const FAILURE_REST_MS = 5 * 60_000;
const MAX_RETRY_AFTER_MS = 60 * 60_000;

export type KagiUnavailableReason =
  | 'daily_limit'
  | 'monthly_limit'
  | 'unavailable'
  | 'resting';

export class KagiUnavailableError extends Error {
  readonly reason: KagiUnavailableReason;

  constructor(reason: KagiUnavailableReason) {
    let message = 'Kagi not asked: the request is currently unavailable';
    if (reason === 'daily_limit' || reason === 'monthly_limit') {
      let budget = reason === 'daily_limit' ? 2 : 10;
      try {
        const config = getConfig();
        budget = reason === 'daily_limit' ? config.kagiDailyBudgetUsd : config.kagiMonthlyBudgetUsd;
      } catch {
        // Keep the plain-language error even if configuration is unavailable.
      }
      message = `Kagi not asked: the ${reason === 'daily_limit' ? 'daily' : 'monthly'} limit of ${String(budget)} USD is used up`;
    } else if (reason === 'unavailable') {
      message = 'Kagi not asked: the spending ledger is unavailable';
    } else if (reason === 'resting') {
      message = 'Kagi not asked: Kagi is resting after a recent failure';
    }
    super(message);
    this.name = 'KagiUnavailableError';
    this.reason = reason;
  }
}

interface MemoryEntry {
  createdAt: number;
  results: RawSearchResult[];
}

const memory = new Map<string, MemoryEntry>();
const inFlight = new Map<string, Promise<RawSearchResult[]>>();
let restingUntil = 0;
let consecutiveFailures = 0;

/** Test-only reset for module-local rest and transient memory state. */
export function _resetKagiForTest(): void {
  memory.clear();
  inFlight.clear();
  restingUntil = 0;
  consecutiveFailures = 0;
}

function copyResults(results: RawSearchResult[]): RawSearchResult[] {
  return results.map((result) => ({ ...result }));
}

function redact(value: string, key: string): string {
  return key ? value.split(key).join('[redacted]') : value;
}

function redactError(err: unknown, key: string): unknown {
  const message = err instanceof Error ? err.message : String(err);
  if (!message.includes(key)) return err;
  const copy = new Error(redact(message, key));
  if (err instanceof Error) copy.name = err.name;
  return copy;
}

function recordFailure(restMs?: number): void {
  if (restMs !== undefined) {
    restingUntil = Math.max(restingUntil, Date.now() + restMs);
    return;
  }
  consecutiveFailures += 1;
  if (consecutiveFailures >= 3) {
    restingUntil = Math.max(restingUntil, Date.now() + FAILURE_REST_MS);
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

function normalizeDomain(raw: string): string {
  let value = raw.trim().toLowerCase();
  if (!value) return '';
  value = value.replace(/^[a-z][a-z0-9+.-]*:\/\//, '');
  value = value.split(/[/?#]/, 1)[0];
  value = value.replace(/^\*\./, '').replace(/^\./, '');
  const at = value.lastIndexOf('@');
  if (at >= 0) value = value.slice(at + 1);
  try {
    return new URL(`https://${value}`).hostname;
  } catch {
    return '';
  }
}

function normalizeDomains(domains: string[] | undefined): string[] {
  if (!Array.isArray(domains)) return [];
  return domains.map((domain) => typeof domain === 'string' ? normalizeDomain(domain) : '').filter(Boolean);
}

function oneYearAgo(): string {
  const date = new Date();
  date.setUTCFullYear(date.getUTCFullYear() - 1);
  return date.toISOString().slice(0, 10);
}

interface KagiRequestBody {
  query: string;
  workflow: 'news' | 'search';
  limit: number;
  timeout: number;
  filters?: { after?: string; before?: string; region?: string };
  lens?: {
    sites_included?: string[];
    sites_excluded?: string[];
    time_relative?: string;
  };
}

function requestBody(query: string, options: SearchEngineOptions): KagiRequestBody {
  const requested = options.maxResults ?? 10;
  const limit = Number.isFinite(requested)
    ? Math.min(20, Math.max(1, Math.trunc(requested)))
    : 10;
  const body: KagiRequestBody = {
    query,
    workflow: options.category === 'news' ? 'news' : 'search',
    limit,
    timeout: 4,
  };

  const filters: NonNullable<KagiRequestBody['filters']> = {};
  if (options.fromDate) filters.after = options.fromDate;
  if (options.toDate) filters.before = options.toDate;
  if (options.country) filters.region = options.country.toLowerCase();
  if (options.timeRange === 'year' && !options.fromDate) filters.after = oneYearAgo();
  if (Object.keys(filters).length > 0) body.filters = filters;

  const lens: NonNullable<KagiRequestBody['lens']> = {};
  const included = normalizeDomains(options.includeDomains);
  const excluded = normalizeDomains(options.excludeDomains);
  if (included.length > 0) lens.sites_included = included;
  if (excluded.length > 0) lens.sites_excluded = excluded;
  if (options.timeRange === 'day' || options.timeRange === 'week' || options.timeRange === 'month') {
    lens.time_relative = options.timeRange;
  }
  if (Object.keys(lens).length > 0) body.lens = lens;
  return body;
}

/** Kagi marks matched words with tags and escapes the rest. */
function plainText(value: string): string {
  return value
    .replace(/<\/?(?:strong|b|em|i|mark)>/gi, '')
    .replace(/&(lt|gt|quot|#39|nbsp);/g, (_, name: string) => ({ lt: '<', gt: '>', quot: '"', '#39': "'", nbsp: ' ' })[name] ?? '')
    .replace(/&amp;/g, '&');
}

function parseResults(payload: unknown, workflow: 'news' | 'search', limit: number): RawSearchResult[] {
  if (!isRecord(payload) || !isRecord(payload.data)) return [];
  const data = payload.data;
  const news = Array.isArray(data.news) ? data.news : undefined;
  const search = Array.isArray(data.search) ? data.search : undefined;
  const items = workflow === 'news' ? news ?? search ?? [] : search ?? [];
  const out: RawSearchResult[] = [];

  for (let i = 0; i < items.length && out.length < limit; i++) {
    const item = items[i];
    if (!isRecord(item) || typeof item.url !== 'string' || typeof item.title !== 'string' || !item.title.trim()) {
      continue;
    }
    let url: URL;
    try {
      url = new URL(item.url);
    } catch {
      continue;
    }
    if ((url.protocol !== 'http:' && url.protocol !== 'https:') || !url.hostname) continue;

    let publishedDate: string | undefined;
    if (typeof item.time === 'string' || typeof item.time === 'number') {
      const date = new Date(item.time);
      if (Number.isFinite(date.getTime())) publishedDate = date.toISOString();
    }
    out.push({
      title: plainText(item.title),
      url: item.url,
      snippet: typeof item.snippet === 'string' ? plainText(item.snippet) : '',
      relevance_score: 1 - i / Math.max(items.length, 1),
      engine: 'kagi',
      ...(publishedDate ? { published_date: publishedDate } : {}),
    });
  }
  return out;
}

function remember(key: string, results: RawSearchResult[]): void {
  const now = Date.now();
  for (const [cachedKey, entry] of memory) {
    if (now - entry.createdAt >= MEMORY_TTL_MS) memory.delete(cachedKey);
  }
  memory.delete(key);
  memory.set(key, { createdAt: now, results: copyResults(results) });
  while (memory.size > MEMORY_MAX_ENTRIES) {
    const oldest = memory.keys().next().value as string | undefined;
    if (oldest === undefined) break;
    memory.delete(oldest);
  }
}

export class KagiEngine implements SearchEngine {
  name = 'kagi';

  async search(query: string, options: SearchEngineOptions = {}): Promise<RawSearchResult[]> {
    const body = requestBody(query, options);
    const key = JSON.stringify(body);
    const cached = memory.get(key);
    if (cached) {
      if (Date.now() - cached.createdAt < MEMORY_TTL_MS) return copyResults(cached.results);
      memory.delete(key);
    }

    const pending = inFlight.get(key);
    if (pending) return copyResults(await pending);

    // A stored answer costs nothing, so only a new request waits out a rest.
    if (restingUntil > Date.now()) throw new KagiUnavailableError('resting');

    const promise = this.request(body, options.timeoutMs ?? 8000).then((results) => {
      remember(key, results);
      return results;
    });
    inFlight.set(key, promise);
    try {
      return copyResults(await promise);
    } finally {
      if (inFlight.get(key) === promise) inFlight.delete(key);
    }
  }

  private async request(body: KagiRequestBody, timeoutMs: number): Promise<RawSearchResult[]> {
    const config = getConfig();
    const apiKey = config.kagiApiKey;
    if (!apiKey) throw new Error('WIGOLO_KAGI_API_KEY not set');

    const reservation = reservePaidRequest('kagi', KAGI_REQUEST_MICROUSD, {
      dailyMicroUsd: Math.round(config.kagiDailyBudgetUsd * 1_000_000),
      monthlyMicroUsd: Math.round(config.kagiMonthlyBudgetUsd * 1_000_000),
    });
    if (!reservation.ok) throw new KagiUnavailableError(reservation.reason);

    const started = Date.now();
    let results: RawSearchResult[] = [];
    let failureRecorded = false;
    try {
      log.debug('querying kagi api', { query: redact(body.query, apiKey) });
      const response = await fetch('https://kagi.com/api/v1/search', {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${apiKey}`,
          'Content-Type': 'application/json',
          Accept: 'application/json',
        },
        body: JSON.stringify(body),
        redirect: 'error',
        signal: AbortSignal.timeout(timeoutMs),
      });

      if (!response.ok) {
        const error = engineHttpError('Kagi', response);
        if (response.status === 400 || response.status === 401 || response.status === 403 || response.status === 429) {
          refundPaidRequest('kagi', reservation.day, KAGI_REQUEST_MICROUSD);
        }
        failureRecorded = true;
        if (response.status === 401 || response.status === 403) {
          recordFailure(AUTH_REST_MS);
        } else if (response.status === 429) {
          const retryAfterMs = (error as Error & { retryAfterMs?: number }).retryAfterMs;
          recordFailure(typeof retryAfterMs === 'number' && Number.isFinite(retryAfterMs)
            ? Math.min(Math.max(0, retryAfterMs), MAX_RETRY_AFTER_MS)
            : RATE_LIMIT_REST_MS);
        } else {
          recordFailure();
        }
        throw error;
      }

      const payload = await engineJson(response);
      results = parseResults(payload, body.workflow, body.limit);
      consecutiveFailures = 0;
      return results;
    } catch (err) {
      if (!failureRecorded) recordFailure();
      throw redactError(err, apiKey);
    } finally {
      let todayUsd = 0;
      let monthUsd = 0;
      try {
        const usage = paidUsage('kagi');
        todayUsd = usage.todayMicroUsd / 1_000_000;
        monthUsd = usage.monthMicroUsd / 1_000_000;
      } catch {
        // Logging must not change the result of an already-paid request.
      }
      log.info('kagi paid request', {
        results: results.length,
        latencyMs: Date.now() - started,
        todayUsd,
        monthUsd,
      });
    }
  }
}

export function kagiReady(): boolean {
  const config = getConfig();
  return Boolean(
    config.kagiApiKey
    && config.kagiDailyBudgetUsd > 0
    && config.kagiMonthlyBudgetUsd > 0
    && !config.searchDisabledEngines.has('kagi'),
  );
}
