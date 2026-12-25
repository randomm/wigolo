// The one-shot CLI searches through the same direct engine pool as the server,
// plugins included, and plugin loading failures never remove the built-ins.
// WHY: the CLI built a bare Bing+DuckDuckGo pair with no plugins and no breaker.
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { Writable } from 'node:stream';
import type { SearchEngine } from '../../../src/types.js';

const { loadPluginsMock } = vi.hoisted(() => ({ loadPluginsMock: vi.fn() }));
vi.mock('../../../src/plugins/loader.js', () => ({ loadPlugins: loadPluginsMock }));
vi.mock('../../../src/searxng/bootstrap.js', () => ({
  resolveSearchBackend: vi.fn(() => { throw new Error('must not be called'); }),
  getBootstrapState: vi.fn(() => { throw new Error('must not be called'); }),
}));
vi.mock('../../../src/cache/db.js', () => ({ initDatabase: vi.fn(), closeDatabase: vi.fn() }));
vi.mock('../../../src/fetch/browser-pool.js', () => ({
  BrowserPool: class { shutdown = vi.fn(async () => {}); },
}));
vi.mock('../../../src/cli/shutdown.js', () => ({ shutdownCli: vi.fn(async () => {}) }));
vi.mock('../../../src/tools/research.js', () => ({ handleResearch: vi.fn() }));

import { handleResearch } from '../../../src/tools/research.js';
import { runTool } from '../../../src/cli/tool-run.js';
import { resetConfig } from '../../../src/config.js';
import { setPluginSearchEngines } from '../../../src/search/core/plugin-engines.js';
import { _resetGeneralEnginesForTest } from '../../../src/search/core/verticals/general.js';

function quietStdout(): () => void {
  const original = process.stdout.write.bind(process.stdout);
  const sink = new Writable({ write(_c, _e, cb) { cb(); } });
  process.stdout.write = ((chunk: string | Uint8Array) => { void chunk; return true; }) as typeof process.stdout.write;
  return () => { process.stdout.write = original; sink.destroy(); };
}

function stubPlugin(name: string): SearchEngine {
  return { name, search: vi.fn().mockResolvedValue([]) } as unknown as SearchEngine;
}

async function enginesForResearch(): Promise<string[]> {
  vi.mocked(handleResearch).mockResolvedValue({
    report: 'r', sources: [], sub_queries: [], citations: [],
  } as unknown as Awaited<ReturnType<typeof handleResearch>>);
  const restore = quietStdout();
  try {
    await runTool('research', ['what is rag', '--json']);
  } finally {
    restore();
  }
  const engines = vi.mocked(handleResearch).mock.calls.at(-1)?.[1] as SearchEngine[];
  return engines.map((e) => e.name);
}

beforeEach(() => {
  vi.clearAllMocks();
  resetConfig();
  _resetGeneralEnginesForTest();
  setPluginSearchEngines([]);
});

describe('CLI engine pool', () => {
  it('includes a loaded plugin engine after the built-in pair', async () => {
    loadPluginsMock.mockResolvedValue({
      extractors: [], searchEngines: [stubPlugin('cli-plugin')], loaded: [], errors: [],
    });
    const names = await enginesForResearch();
    expect(names).toEqual(['bing', 'duckduckgo', 'cli-plugin']);
  });

  it('keeps the built-in pair when plugin loading throws', async () => {
    loadPluginsMock.mockRejectedValue(new Error('plugin dir unreadable'));
    const names = await enginesForResearch();
    expect(names).toEqual(['bing', 'duckduckgo']);
  });
});
