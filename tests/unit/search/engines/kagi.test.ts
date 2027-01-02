import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  KagiEngine,
  KAGI_REQUEST_MICROUSD,
  KagiUnavailableError,
  _resetKagiForTest,
  kagiReady,
} from '../../../../src/search/engines/kagi.js';
import { getConfig, resetConfig, SEARCH_ENGINE_NAMES } from '../../../../src/config.js';
import {
  closeDatabase,
  initDatabase,
} from '../../../../src/cache/db.js';
import { _resetMigrationGuard } from '../../../../src/cache/migrations/runner.js';
import { paidUsage } from '../../../../src/cache/paid-usage.js';

const info = vi.hoisted(() => vi.fn());
const debug = vi.hoisted(() => vi.fn());
vi.mock('../../../../src/logger.js', () => ({
  createLogger: () => ({ debug, info, warn: vi.fn(), error: vi.fn() }),
}));

const KEY = 'kagi-test-secret-that-must-not-leak';
const originalEnv = process.env;
const engine = new KagiEngine();

function jsonResponse(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(typeof body === 'string' ? body : JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json', ...headers },
  });
}

function oneResult(title = 'A result'): unknown {
  return {
    data: {
      search: [{ url: 'https://example.com/a', title, snippet: 'A snippet', time: '2027-01-01T00:00:00Z' }],
    },
  };
}

function usage() {
  return paidUsage('kagi', new Date());
}

describe('KagiEngine', () => {
  let fetchMock: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    process.env = { ...originalEnv };
    delete process.env.WIGOLO_DISABLE_ENGINES;
    process.env.WIGOLO_CONFIG_PATH = join(tmpdir(), `wigolo-kagi-test-${process.pid}-${Math.random()}.json`);
    process.env.WIGOLO_KAGI_API_KEY = KEY;
    process.env.WIGOLO_KAGI_DAILY_BUDGET_USD = '2';
    process.env.WIGOLO_KAGI_MONTHLY_BUDGET_USD = '10';
    resetConfig();
    _resetKagiForTest();
    _resetMigrationGuard();
    initDatabase(':memory:');
    info.mockClear();
    debug.mockClear();
    fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
  });

  afterEach(() => {
    closeDatabase();
    _resetKagiForTest();
    vi.unstubAllGlobals();
    vi.useRealTimers();
    process.env = originalEnv;
    resetConfig();
  });

  it('sends the authenticated request shape and normalizes filters and lenses', async () => {
    fetchMock.mockResolvedValue(jsonResponse(oneResult()));
    await engine.search('cats', {
      category: 'news',
      maxResults: 99,
      timeoutMs: 1234,
      fromDate: '2026-01-01',
      toDate: '2027-01-01',
      country: 'GB',
      includeDomains: [' HTTPS://*.Example.COM/path ', '', '.Other.org/x'],
      excludeDomains: ['*.Bad.com/path'],
      timeRange: 'week',
    });

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe('https://kagi.com/api/v1/search');
    expect(init.method).toBe('POST');
    expect(init.redirect).toBe('error');
    expect(init.headers).toMatchObject({
      Authorization: `Bearer ${KEY}`,
      'Content-Type': 'application/json',
      Accept: 'application/json',
    });
    expect(init.signal).toBeInstanceOf(AbortSignal);
    expect(JSON.parse(init.body)).toEqual({
      query: 'cats',
      workflow: 'news',
      limit: 20,
      timeout: 4,
      filters: { after: '2026-01-01', before: '2027-01-01', region: 'gb' },
      lens: {
        sites_included: ['example.com', 'other.org'],
        sites_excluded: ['bad.com'],
        time_relative: 'week',
      },
    });
  });

  it('uses a one-year filter for year unless fromDate is already set', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2027-01-02T12:00:00.000Z'));
    fetchMock.mockImplementation(async () => jsonResponse(oneResult()));
    await engine.search('year query', { timeRange: 'year' });
    expect(JSON.parse(fetchMock.mock.calls[0][1].body).filters.after).toBe('2026-01-02');

    await engine.search('year query with from', { timeRange: 'year', fromDate: '2025-02-03' });
    expect(JSON.parse(fetchMock.mock.calls[1][1].body).filters.after).toBe('2025-02-03');
  });

  it('parses news fallback, valid dates, scores, and tolerates malformed payloads', async () => {
    fetchMock.mockResolvedValue(jsonResponse({
      data: {
        news: null,
        search: [
          { url: 'https://example.com/good', title: 'Good', snippet: 'Snippet', time: 'not-a-date' },
          { url: 'ftp://example.com/no', title: 'Bad protocol' },
          { url: 'https://example.com/no-title' },
          { url: 'https://example.com/second', title: 'Second', time: '2027-01-02T03:04:05Z' },
        ],
      },
    }));
    const results = await engine.search('parse results');
    expect(results).toHaveLength(2);
    expect(results[0]).toMatchObject({ title: 'Good', engine: 'kagi', relevance_score: 1 });
    expect(results[0].published_date).toBeUndefined();
    expect(results[1]).toMatchObject({
      title: 'Second',
      engine: 'kagi',
      published_date: '2027-01-02T03:04:05.000Z',
      relevance_score: 1 - 3 / 4,
    });

    fetchMock.mockResolvedValue(jsonResponse({ data: null }));
    await expect(engine.search('null data')).resolves.toEqual([]);
    fetchMock.mockResolvedValue(jsonResponse({ data: { search: 'wrong' } }));
    await expect(engine.search('wrong data')).resolves.toEqual([]);
  });

  it('removes the highlight tags and decodes the text around them', async () => {
    fetchMock.mockResolvedValue(jsonResponse({
      data: { search: [{ url: 'https://example.com/a', title: '<b>Cats</b> &amp; dogs', snippet: 'use <strong>a</strong> &lt;div&gt; &amp;lt;' }] },
    }));
    const [row] = await engine.search('q');
    expect(row).toMatchObject({ title: 'Cats & dogs', snippet: 'use a <div> &lt;' });
  });

  it('answers from memory while Kagi rests', async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse(oneResult())).mockResolvedValueOnce(jsonResponse({}, 401));
    await engine.search('kept');
    await expect(engine.search('other')).rejects.toThrow('401');
    await expect(engine.search('kept')).resolves.toHaveLength(1);
    await expect(engine.search('third')).rejects.toThrow('resting');
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('serves identical bodies from copied memory for less than 60 seconds', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2027-01-02T12:00:00.000Z'));
    fetchMock.mockImplementation(async () => jsonResponse(oneResult('Stored')));

    const first = await engine.search('memory query');
    first[0].title = 'caller mutation';
    const second = await engine.search('memory query');
    expect(second[0].title).toBe('Stored');
    expect(fetchMock).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(59_999);
    await engine.search('memory query');
    expect(fetchMock).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    await engine.search('memory query');
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('shares an in-flight request but returns independent result copies', async () => {
    let resolveFetch!: (response: Response) => void;
    fetchMock.mockReturnValue(new Promise<Response>((resolve) => { resolveFetch = resolve; }));
    const firstPromise = engine.search('in flight');
    const secondPromise = engine.search('in flight');
    expect(fetchMock).toHaveBeenCalledTimes(1);
    resolveFetch(jsonResponse(oneResult('Shared')));
    const [first, second] = await Promise.all([firstPromise, secondPromise]);
    first[0].title = 'changed';
    expect(second[0].title).toBe('Shared');
    expect(usage().requestsToday).toBe(1);
  });

  it.each([400, 401, 403, 429])('refunds refused status %i', async (status) => {
    fetchMock.mockResolvedValue(jsonResponse({ error: 'refused' }, status));
    await expect(engine.search(`refused ${status}`)).rejects.toThrow();
    expect(usage()).toMatchObject({ todayMicroUsd: 0, requestsToday: 0 });
  });

  it('does not refund other 4xx responses', async () => {
    fetchMock.mockResolvedValue(jsonResponse({ error: 'not found' }, 404));
    await expect(engine.search('not found query')).rejects.toThrow();
    expect(usage().todayMicroUsd).toBe(KAGI_REQUEST_MICROUSD);
  });

  it('keeps the charge for a timeout', async () => {
    fetchMock.mockRejectedValue(new DOMException('timed out', 'TimeoutError'));
    await expect(engine.search('timeout query')).rejects.toThrow();
    expect(usage().todayMicroUsd).toBe(KAGI_REQUEST_MICROUSD);
  });

  it('keeps the charge for network errors, 5xx, and unreadable bodies', async () => {
    fetchMock.mockRejectedValueOnce(new Error('offline'));
    await expect(engine.search('network query')).rejects.toThrow();
    fetchMock.mockResolvedValueOnce(jsonResponse({ error: 'server' }, 500));
    await expect(engine.search('server query')).rejects.toThrow();
    fetchMock.mockResolvedValueOnce(jsonResponse('{not json'));
    await expect(engine.search('body query')).rejects.toThrow();
    expect(usage().todayMicroUsd).toBe(3 * KAGI_REQUEST_MICROUSD);
  });

  it('rests after 401/403 without another request or reservation', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2027-01-02T12:00:00.000Z'));
    fetchMock.mockResolvedValueOnce(jsonResponse({ error: 'unauthorized' }, 401));
    await expect(engine.search('auth query')).rejects.toThrow();
    await expect(engine.search('while resting')).rejects.toBeInstanceOf(KagiUnavailableError);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(usage().todayMicroUsd).toBe(0);

    await vi.advanceTimersByTimeAsync(15 * 60_000);
    fetchMock.mockResolvedValueOnce(jsonResponse(oneResult()));
    await expect(engine.search('after rest')).resolves.toHaveLength(1);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('honours Retry-After on 429, capped at one hour', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2027-01-02T12:00:00.000Z'));
    fetchMock.mockResolvedValueOnce(jsonResponse({ error: 'slow down' }, 429, { 'Retry-After': '7200' }));
    await expect(engine.search('rate limited')).rejects.toThrow();
    await vi.advanceTimersByTimeAsync(60 * 60_000 - 1);
    await expect(engine.search('still resting')).rejects.toBeInstanceOf(KagiUnavailableError);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    fetchMock.mockResolvedValueOnce(jsonResponse(oneResult()));
    await engine.search('after rate limit');
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('rests after three other failures and resets that count on success', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2027-01-02T12:00:00.000Z'));
    fetchMock.mockResolvedValue(jsonResponse({ error: 'server' }, 500));
    for (const query of ['failure one', 'failure two', 'failure three']) {
      await expect(engine.search(query)).rejects.toThrow();
    }
    await expect(engine.search('resting after failures')).rejects.toBeInstanceOf(KagiUnavailableError);
    expect(fetchMock).toHaveBeenCalledTimes(3);
    expect(usage().todayMicroUsd).toBe(3 * KAGI_REQUEST_MICROUSD);

    await vi.advanceTimersByTimeAsync(5 * 60_000);
    fetchMock.mockResolvedValueOnce(jsonResponse(oneResult()));
    await engine.search('successful reset');
    fetchMock.mockResolvedValue(jsonResponse({ error: 'server' }, 500));
    await expect(engine.search('new failure one')).rejects.toThrow();
    await expect(engine.search('new failure two')).rejects.toThrow();
    await expect(engine.search('new failure three')).rejects.toThrow();
    await expect(engine.search('resting again')).rejects.toBeInstanceOf(KagiUnavailableError);
    expect(fetchMock).toHaveBeenCalledTimes(7);
  });

  it('does not send a request when the ledger is unavailable', async () => {
    closeDatabase();
    await expect(engine.search('ledger unavailable')).rejects.toBeInstanceOf(KagiUnavailableError);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('never puts the key in thrown messages or log lines', async () => {
    fetchMock.mockRejectedValue(new Error(`upstream rejected ${KEY}`));
    let thrown: unknown;
    try {
      await engine.search('secret query');
    } catch (err) {
      thrown = err;
    }
    expect(String(thrown)).not.toContain(KEY);
    for (const call of [...info.mock.calls, ...debug.mock.calls]) {
      expect(JSON.stringify(call)).not.toContain(KEY);
    }
  });

  it('logs paid request totals without the key', async () => {
    fetchMock.mockResolvedValue(jsonResponse(oneResult()));
    await engine.search('logged query');
    expect(info).toHaveBeenCalledWith('kagi paid request', expect.objectContaining({
      results: 1,
      latencyMs: expect.any(Number),
      todayUsd: 0.012,
      monthUsd: 0.012,
    }));
    for (const call of info.mock.calls) expect(JSON.stringify(call)).not.toContain(KEY);
  });

  it('refuses an exhausted budget before fetching', async () => {
    process.env.WIGOLO_KAGI_DAILY_BUDGET_USD = '0';
    resetConfig();
    await expect(engine.search('budget off')).rejects.toMatchObject({ reason: 'daily_limit' });
    expect(fetchMock).not.toHaveBeenCalled();
    expect(usage().todayMicroUsd).toBe(0);
  });

  it('uses a five-minute rest for 429 without Retry-After', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2027-01-02T12:00:00.000Z'));
    fetchMock.mockResolvedValueOnce(jsonResponse({ error: 'slow down' }, 429));
    await expect(engine.search('default rate rest')).rejects.toThrow();
    await vi.advanceTimersByTimeAsync(5 * 60_000 - 1);
    await expect(engine.search('default rate rest waiting')).rejects.toBeInstanceOf(KagiUnavailableError);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    fetchMock.mockResolvedValueOnce(jsonResponse(oneResult()));
    await engine.search('default rate rest done');
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('drops the oldest entry when memory exceeds 100 results', async () => {
    fetchMock.mockImplementation(async () => jsonResponse(oneResult()));
    for (let i = 0; i < 101; i++) await engine.search(`memory entry ${i}`);
    expect(fetchMock).toHaveBeenCalledTimes(101);
    await engine.search('memory entry 0');
    expect(fetchMock).toHaveBeenCalledTimes(102);
  });

  it('is ready only with a key, positive budgets, and no disable-list entry', () => {
    expect(kagiReady()).toBe(true);
    expect(SEARCH_ENGINE_NAMES).toContain('kagi');
    process.env.WIGOLO_KAGI_DAILY_BUDGET_USD = '0';
    resetConfig();
    expect(kagiReady()).toBe(false);
    process.env.WIGOLO_KAGI_DAILY_BUDGET_USD = '2';
    process.env.WIGOLO_KAGI_MONTHLY_BUDGET_USD = '0';
    resetConfig();
    expect(kagiReady()).toBe(false);
    process.env.WIGOLO_KAGI_MONTHLY_BUDGET_USD = '10';
    process.env.WIGOLO_DISABLE_ENGINES = 'kagi';
    resetConfig();
    expect(kagiReady()).toBe(false);
    expect(getConfig().searchDisabledEngines.has('kagi')).toBe(true);
  });
});
