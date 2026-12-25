// The MCP server's direct engine pool is built from the shared pool, after
// plugins have registered, and a plugin load failure keeps the built-ins.
// WHY: the server and the CLI each built their own bare pair; they must match.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { SearchEngine } from '../../../src/types.js';

const { loadPluginsMock } = vi.hoisted(() => ({ loadPluginsMock: vi.fn() }));
vi.mock('../../../src/plugins/loader.js', () => ({ loadPlugins: loadPluginsMock }));

import { resetConfig } from '../../../src/config.js';
import { setPluginSearchEngines } from '../../../src/search/core/plugin-engines.js';
import { _resetGeneralEnginesForTest } from '../../../src/search/core/verticals/general.js';
import { initSubsystems } from '../../../src/server.js';
import { buildDirectEnginePool } from '../../../src/search/engine-pool.js';

let dataDir: string;
let savedDataDir: string | undefined;

beforeEach(() => {
  vi.clearAllMocks();
  savedDataDir = process.env.WIGOLO_DATA_DIR;
  dataDir = mkdtempSync(join(tmpdir(), 'wigolo-server-pool-'));
  process.env.WIGOLO_DATA_DIR = dataDir;
  resetConfig();
  _resetGeneralEnginesForTest();
  setPluginSearchEngines([]);
});

afterEach(() => {
  if (savedDataDir === undefined) delete process.env.WIGOLO_DATA_DIR;
  else process.env.WIGOLO_DATA_DIR = savedDataDir;
  resetConfig();
  _resetGeneralEnginesForTest();
  setPluginSearchEngines([]);
  rmSync(dataDir, { recursive: true, force: true });
});

function stubPlugin(name: string): SearchEngine {
  return { name, search: vi.fn().mockResolvedValue([]) } as unknown as SearchEngine;
}

describe('server engine pool', () => {
  it('includes a loaded plugin engine after the built-in pair', async () => {
    loadPluginsMock.mockResolvedValue({
      extractors: [], searchEngines: [stubPlugin('server-plugin')], loaded: [], errors: [],
    });
    const subs = await initSubsystems();
    try {
      expect(subs.searchEngines.map((e) => e.name)).toEqual(['bing', 'duckduckgo', 'server-plugin']);
    } finally {
      await subs.shutdown();
    }
  }, 30_000);

  it('keeps the built-in pair when plugin loading throws', async () => {
    loadPluginsMock.mockRejectedValue(new Error('plugin dir unreadable'));
    const subs = await initSubsystems();
    try {
      expect(subs.searchEngines.map((e) => e.name)).toEqual(['bing', 'duckduckgo']);
    } finally {
      await subs.shutdown();
    }
  }, 30_000);

  it('has the same engine names as the CLI pool built from the same roster', async () => {
    loadPluginsMock.mockResolvedValue({
      extractors: [], searchEngines: [stubPlugin('shared-plugin')], loaded: [], errors: [],
    });
    const subs = await initSubsystems();
    try {
      const serverNames = subs.searchEngines.map((e) => e.name);
      expect(serverNames).toEqual(buildDirectEnginePool('cli').map((e) => e.name));
    } finally {
      await subs.shutdown();
    }
  }, 30_000);
});
