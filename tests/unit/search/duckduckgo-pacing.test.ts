import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import '../../../src/search/core/verticals/general.js';
import { duckDuckGoMinIntervalMs, resetBreakers, wrapWithRetryAndBreaker, ThrottledError, directPoolHealthy, type EngineOutcome } from '../../../src/search/core/engine-base.js';
import { fanOutSearch } from '../../../src/search/multi-query.js';
import { resetConfig } from '../../../src/config.js';

let dir: string;
const saved = process.env.WIGOLO_DATA_DIR;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'wigolo-ddg-pace-'));
  process.env.WIGOLO_DATA_DIR = dir;
  resetConfig();
  resetBreakers();
});
afterEach(() => {
  if (saved === undefined) delete process.env.WIGOLO_DATA_DIR;
  else process.env.WIGOLO_DATA_DIR = saved;
  resetConfig();
  rmSync(dir, { recursive: true, force: true });
});

describe('DuckDuckGo spacing', () => {
  it('a second search right after the first is skipped, not sent', async () => {
    const search = vi.fn().mockResolvedValue([]);
    const engine = wrapWithRetryAndBreaker({ name: 'duckduckgo', search });
    await engine.search('one', { deadlineAt: Date.now() + 2_500 });
    const second = await engine.search('two', { deadlineAt: Date.now() + 2_500 }).catch((e: unknown) => e);
    expect(second).toBeInstanceOf(ThrottledError);
    expect((second as ThrottledError).cooldownRemainingMs).toBeGreaterThan(5_000);
    expect(search).toHaveBeenCalledTimes(1);
  });

  it('takes the gap from the environment and ignores a value it cannot use', () => {
    expect(duckDuckGoMinIntervalMs(undefined)).toBe(6_000);
    expect(duckDuckGoMinIntervalMs('12000')).toBe(12_000);
    for (const bad of ['', 'soon', '-1', '10', '1.5']) expect(duckDuckGoMinIntervalMs(bad)).toBe(6_000);
  });

  it('a fan-out gives each engine a deadline, so a paced one cannot hold it', async () => {
    const search = vi.fn().mockResolvedValue([]);
    await fanOutSearch(['q'], [{ name: 'any', search }], { maxResults: 5 });
    const { deadlineAt } = search.mock.calls[0][1] as { deadlineAt?: number };
    expect(deadlineAt! - Date.now()).toBeGreaterThan(2_000);
    // Under the DuckDuckGo gap, or a second query would wait it out.
    expect(deadlineAt! - Date.now()).toBeLessThan(6_000);
  });

  it('a search run by an agent plan does not wait out the gap', async () => {
    const search = vi.fn().mockResolvedValue([]);
    const { executeAgentPlan } = await import('../../../src/agent/executor.js');
    const engine = wrapWithRetryAndBreaker({ name: 'duckduckgo', search });
    const started = Date.now();
    await executeAgentPlan(
      { searches: ['one', 'two', 'three'], urls: [], notes: '', samplingUsed: false },
      [engine], {} as never, { maxPages: 1, deadlineMs: started + 60_000 },
    );
    expect(search).toHaveBeenCalledTimes(1);
    expect(Date.now() - started).toBeLessThan(5_500);
  }, 30_000);
});

describe('directPoolHealthy', () => {
  const o = (extra: Partial<EngineOutcome>): EngineOutcome => ({ engine: 'e', ok: false, results: [], latencyMs: 1, ...extra });
  const hit = o({ ok: true, results: [{ title: 't', url: 'https://a.test', snippet: '', relevance_score: 1, engine: 'e' }] });
  const paced = o({ skipped: true, paced: true });
  it.each([
    ['an engine answered', [hit, paced], true],
    ['every web engine was only held back', [paced, o({ ok: true, partialIndex: true })], true],
    ['held back beside a resting engine: nobody was asked', [paced, o({ skipped: true, restReason: 'challenge' })], true],
    ['held back while the engine that was asked refused', [paced, o({ error: 'challenge' })], false],
    ['every engine refused', [o({ error: 'x' })], false],
  ])('%s', (_name, outcomes, healthy) => {
    expect(directPoolHealthy(outcomes as EngineOutcome[])).toBe(healthy);
  });
});
