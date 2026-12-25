import { createLogger } from '../logger.js';
import { registerExtractor } from '../extraction/pipeline.js';
import { setPluginSearchEngines } from '../search/core/plugin-engines.js';
import { loadPlugins } from './loader.js';
import type { PluginRegistry } from './registry.js';

const log = createLogger('server');

// fork: one plugin-loading path for the MCP server and the one-shot CLI, so both
// register the same extractors and search engines. A failure is logged and never
// thrown: the built-in engine pool must survive a broken plugin directory.
export async function loadPluginsIntoRuntime(registry: PluginRegistry): Promise<void> {
  try {
    const pluginResult = await loadPlugins();
    for (const ext of pluginResult.extractors) {
      registry.registerExtractor(ext, ext.name);
      registerExtractor(ext);
    }
    for (const eng of pluginResult.searchEngines) {
      registry.registerSearchEngine(eng, eng.name);
    }
    setPluginSearchEngines(pluginResult.searchEngines);
    if (pluginResult.errors.length > 0) {
      log.warn('some plugins failed to load', {
        errors: pluginResult.errors.map(e => `${e.pluginName}: ${e.message}`),
      });
    }
    if (pluginResult.loaded.length > 0) {
      log.info('plugins loaded', {
        count: pluginResult.loaded.length,
        names: pluginResult.loaded.map(p => p.name),
      });
    }
  } catch (err) {
    log.error('plugin loading failed', { error: String(err) });
  }
}
