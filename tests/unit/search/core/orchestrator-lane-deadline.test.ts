// The last-resort browser lane is bounded by the whole search's total deadline.
// WHY: the lane always got a fresh 16 s wait, so a search whose budget was nearly
// spent could still run a browser past its own timeout. The lane now waits at
// most 16 s and at most what is left of the search (totalDeadlineAt), and it
// does not start when less than MIN_WAVE_MS is left.
import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { RawSearchResult, SearchEngine } from '../../../../src/types.js';
import type { EngineEntry } from '../../../../src/search/core/engine-base.js';

const roster: { general: EngineEntry[] } = { general: [] };

vi.mock('../../../../src/search/core/verticals/general.js', () => ({
  getGeneralEngines: () => roster.general,
  _resetGeneralEnginesForTest: () => {},
}));
vi.mock('../../../../src/search/core/verticals/code.js', () => ({
  getCodeEngines: () => [],
  _resetCodeEnginesForTest: () => {},
}));

// Keep the real pool; record the options each wave is run with.
vi.mock('../../../../src/search/core/engine-base.js', async (importOriginal) => {
  const mod = await importOriginal<typeof import('../../../../src/search/core/engine-base.js')>();
  return { ...mod, runEnginesParallel: vi.fn(mod.runEnginesParallel) };
});

const { runV1Search, MIN_WAVE_MS } = await import('../../../../src/search/core/orchestrator.js');
const { runEnginesParallel } = await import('../../../../src/search/core/engine-base.js');

const QUERY = 'rust borrow checker lifetimes';
const LANE_BUDGET_MS = 16_000;

function onTopic(engine: string): RawSearchResult[] {
  return [1, 2, 3, 4].map((i) => ({
    title: `Rust borrow checker lifetimes guide ${i}`,
    url: `https://${engine}.example/rust-${i}`,
    snippet: 'How the Rust borrow checker reasons about lifetimes.',
    relevance_score: 1,
    engine,
  }));
}

function failing(name: string): EngineEntry {
  const e: SearchEngine = {
    name,
    search: vi.fn(async (): Promise<RawSearchResult[]> => {
      throw new Error(`${name} returned 403`);
    }),
  };
  return { engine: e, weight: 1, quality: 'medium' };
}

function lane(): { entry: EngineEntry; spy: ReturnType<typeof vi.fn> } {
  const spy = vi.fn(async (): Promise<RawSearchResult[]> => onTopic('bing_browser'));
  const e: SearchEngine = { name: 'bing_browser', search: spy };
  return { entry: { engine: e, weight: 1, quality: 'medium', lastResort: true }, spy };
}

/** The soft deadline the lane wave was run with, or undefined if it never ran. */
function laneSoftDeadline(): number | undefined {
  const call = vi.mocked(runEnginesParallel).mock.calls.find(
    ([entries]) => entries.some((e) => e.engine.name === 'bing_browser'),
  );
  return call?.[3]?.softDeadlineMs;
}

beforeEach(() => {
  vi.mocked(runEnginesParallel).mockClear();
  roster.general = [];
});

describe('last-resort lane under the search total deadline', () => {
  it('plenty of search time left: the lane keeps its full 16 s wait', async () => {
    const l = lane();
    roster.general = [failing('bing'), failing('duckduckgo'), l.entry];
    const out = await runV1Search({ query: QUERY, category: 'general', totalDeadlineAt: Date.now() + 60_000 });
    expect(l.spy).toHaveBeenCalledTimes(1);
    expect(laneSoftDeadline()).toBe(LANE_BUDGET_MS);
    expect(out.pool_degraded?.reasons).toContain('last_resort');
  });

  it('5 s of search time left: the lane waits about 5 s, not 16 s', async () => {
    const l = lane();
    roster.general = [failing('bing'), failing('duckduckgo'), l.entry];
    const out = await runV1Search({ query: QUERY, category: 'general', totalDeadlineAt: Date.now() + 5_000 });
    expect(l.spy).toHaveBeenCalledTimes(1);
    const budget = laneSoftDeadline();
    expect(budget).toBeGreaterThan(4_000);
    expect(budget).toBeLessThanOrEqual(5_000);
    expect(out.pool_degraded?.reasons).toContain('last_resort');
  });

  it('under MIN_WAVE_MS left: the lane engine is never called and is not reported as failed', async () => {
    const l = lane();
    roster.general = [failing('bing'), failing('duckduckgo'), l.entry];
    const out = await runV1Search({
      query: QUERY,
      category: 'general',
      totalDeadlineAt: Date.now() + Math.floor(MIN_WAVE_MS / 2),
    });
    expect(l.spy).not.toHaveBeenCalled();
    expect(laneSoftDeadline()).toBeUndefined();
    // Not used: no outcome for the lane, and no last_resort reason.
    expect(out.outcomes.map((o) => o.engine)).not.toContain('bing_browser');
    expect(out.pool_degraded?.reasons ?? []).not.toContain('last_resort');
  });

  it('no totalDeadlineAt: the lane keeps its 16 s wait as before', async () => {
    const l = lane();
    roster.general = [failing('bing'), failing('duckduckgo'), l.entry];
    await runV1Search({ query: QUERY, category: 'general' });
    expect(l.spy).toHaveBeenCalledTimes(1);
    expect(laneSoftDeadline()).toBe(LANE_BUDGET_MS);
  });
});
