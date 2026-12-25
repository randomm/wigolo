// The direct engine pool used by research, agent, find_similar and the hybrid
// path is derived from the general roster, so it inherits the retry/breaker
// wrapping, the plugin entries and the operator disable list.
// WHY: bare engines ignored engine-health rests and pacing, so these tools kept
// calling an engine that was resting after a challenge.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { resetConfig } from '../../../src/config.js';
import { buildDirectEnginePool } from '../../../src/search/engine-pool.js';
import { _resetGeneralEnginesForTest, getGeneralEngines } from '../../../src/search/core/verticals/general.js';
import { setPluginSearchEngines, getPluginEngineEntries } from '../../../src/search/core/plugin-engines.js';
import type { RawSearchResult, SearchEngine } from '../../../src/types.js';

let dataDir: string;
let savedEnv: Record<string, string | undefined>;

beforeEach(() => {
  dataDir = mkdtempSync(join(tmpdir(), 'wigolo-pool-'));
  savedEnv = {
    WIGOLO_DATA_DIR: process.env.WIGOLO_DATA_DIR,
    WIGOLO_DISABLE_ENGINES: process.env.WIGOLO_DISABLE_ENGINES,
    BRAVE_API_KEY: process.env.BRAVE_API_KEY,
  };
  process.env.WIGOLO_DATA_DIR = dataDir;
  delete process.env.WIGOLO_DISABLE_ENGINES;
  delete process.env.BRAVE_API_KEY;
  resetConfig();
  _resetGeneralEnginesForTest();
  setPluginSearchEngines([]);
});

afterEach(() => {
  for (const [k, v] of Object.entries(savedEnv)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  resetConfig();
  _resetGeneralEnginesForTest();
  setPluginSearchEngines([]);
  rmSync(dataDir, { recursive: true, force: true });
});

function stubPlugin(name: string, results: RawSearchResult[] = []): SearchEngine {
  return { name, search: vi.fn().mockResolvedValue(results) } as unknown as SearchEngine;
}

describe('buildDirectEnginePool', () => {
  it('keeps Bing then DuckDuckGo in roster order and drops opt-in, last-resort, secondary and partial-index engines', () => {
    const names = buildDirectEnginePool('test').map((e) => e.name);
    expect(names).toEqual(['bing', 'duckduckgo']);
  });

  it('adds Brave after the defaults when a Brave key is configured', () => {
    process.env.BRAVE_API_KEY = 'test-key';
    resetConfig();
    _resetGeneralEnginesForTest();
    const names = buildDirectEnginePool('test').map((e) => e.name);
    expect(names).toEqual(['bing', 'duckduckgo', 'brave']);
  });

  it('omits an engine the operator disabled', () => {
    process.env.WIGOLO_DISABLE_ENGINES = 'bing';
    resetConfig();
    _resetGeneralEnginesForTest();
    const names = buildDirectEnginePool('test').map((e) => e.name);
    expect(names).not.toContain('bing');
    expect(names).toContain('duckduckgo');
  });

  it('appends plugin engines after the built-ins, already wrapped and not wrapped again', () => {
    const plugin = stubPlugin('my-plugin');
    setPluginSearchEngines([plugin]);
    const pool = buildDirectEnginePool('test');
    expect(pool.map((e) => e.name)).toEqual(['bing', 'duckduckgo', 'my-plugin']);
    const wrapped = getPluginEngineEntries()[0].engine;
    expect(pool[pool.length - 1]).toBe(wrapped);
  });

  it('returns the bare engine objects of the general roster, not its entries', () => {
    const pool = buildDirectEnginePool('test');
    const roster = getGeneralEngines();
    const byName = new Map(roster.map((e) => [e.engine.name, e.engine]));
    for (const engine of pool) {
      expect(engine).toBe(byName.get(engine.name));
      expect(engine).not.toHaveProperty('weight');
    }
  });

  it('returns a fresh array on every call so callers may mutate it', () => {
    const first = buildDirectEnginePool('test');
    first.splice(0, first.length);
    first.push(stubPlugin('intruder'));
    const second = buildDirectEnginePool('test');
    expect(second.map((e) => e.name)).toEqual(['bing', 'duckduckgo']);
    expect(second).not.toBe(first);
  });

  it('gives the same names for every label (server and CLI pools match)', () => {
    setPluginSearchEngines([stubPlugin('my-plugin')]);
    expect(buildDirectEnginePool('server').map((e) => e.name))
      .toEqual(buildDirectEnginePool('cli').map((e) => e.name));
  });
});
