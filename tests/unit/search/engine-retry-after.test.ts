// A Retry-After from an engine is honoured before the in-call retry, not after it.
// WHY: the in-call retry waits about 100 ms and sends again, straight into the
// rate limit the engine just named. The rest that Retry-After sets is recorded
// after the loop, so the retry has to stop on its own when the answer says wait.
// These tests use the default retry config (no retryAttempts override).
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { resetConfig } from '../../../src/config.js';
import {
  BreakerOpenError,
  engineHttpError,
  wrapWithRetryAndBreaker,
} from '../../../src/search/core/engine-base.js';
import { readEngineRecord } from '../../../src/search/core/engine-ledger.js';
import type { RawSearchResult, SearchEngine } from '../../../src/types.js';

let dataDir: string;
let savedDataDir: string | undefined;

beforeEach(() => {
  savedDataDir = process.env.WIGOLO_DATA_DIR;
  dataDir = mkdtempSync(join(tmpdir(), 'wigolo-retry-after-'));
  process.env.WIGOLO_DATA_DIR = dataDir;
  resetConfig();
});

afterEach(() => {
  if (savedDataDir === undefined) delete process.env.WIGOLO_DATA_DIR;
  else process.env.WIGOLO_DATA_DIR = savedDataDir;
  resetConfig();
  rmSync(dataDir, { recursive: true, force: true });
});

/** An engine whose every request fails with the error `fail` builds. */
function failing(name: string, fail: () => Error): SearchEngine & { calls: number } {
  const engine = {
    name,
    calls: 0,
    async search(): Promise<RawSearchResult[]> {
      engine.calls++;
      throw fail();
    },
  };
  return engine;
}

describe('Retry-After is honoured before the in-call retry', () => {
  it('a 429 with Retry-After: 30 sends one request and rests the engine about 30 s', async () => {
    const engine = failing('retryafter30', () =>
      engineHttpError('Limited', new Response('', { status: 429, headers: { 'Retry-After': '30' } })),
    );
    const wrapped = wrapWithRetryAndBreaker(engine);

    await expect(wrapped.search('q')).rejects.toThrow('Limited returned 429');
    expect(engine.calls).toBe(1);

    const rec = readEngineRecord('retryafter30');
    expect(rec).toMatchObject({ reason: 'rate-limit' });
    const restLeftMs = rec!.restingUntil - Date.now();
    expect(restLeftMs).toBeGreaterThan(29_000);
    expect(restLeftMs).toBeLessThanOrEqual(30_000);

    const err = await wrapped.search('q').catch((e: unknown) => e);
    expect(err).toBeInstanceOf(BreakerOpenError);
    expect(engine.calls).toBe(1);
  });

  it('a 500 without Retry-After still retries under the default config', async () => {
    const engine = failing('plain500', () => new Error('Plain returned 500'));
    const wrapped = wrapWithRetryAndBreaker(engine);

    await expect(wrapped.search('q')).rejects.toThrow('Plain returned 500');
    expect(engine.calls).toBe(2);
  });

  it('a Retry-After of 0 still retries under the default config', async () => {
    const engine = failing('zero429', () =>
      engineHttpError('Zero', new Response('', { status: 429, headers: { 'Retry-After': '0' } })),
    );
    const wrapped = wrapWithRetryAndBreaker(engine);

    await expect(wrapped.search('q')).rejects.toThrow('Zero returned 429');
    expect(engine.calls).toBe(2);
  });
});
