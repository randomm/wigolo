import type {
  SearchInput,
  SearchOutput,
  SearchEngine,
  ProgressCallback,
  StageResult,
} from '../types.js';
import type { SmartRouter } from '../fetch/router.js';
import type { BackendStatus } from '../server/backend-status.js';
import type { SamplingCapableServer } from '../search/sampling.js';
import { getSearchProvider } from '../providers/search-provider.js';
import { liftSiteOperators } from '../search/site-operator.js';
import { adviseSearch } from '../search/failure-advice.js';

/**
 * Thin handler — validates wiring args and delegates to the selected search
 * provider (core by default, searxng opt-in via WIGOLO_SEARCH=searxng, hybrid
 * via WIGOLO_SEARCH=hybrid).
 *
 * Core orchestration lives in `src/search/core/`; the legacy SearXNG
 * orchestrator lives in `src/search/legacy/`.
 */
export async function handleSearch(
  input: SearchInput,
  engines: SearchEngine[],
  router: SmartRouter,
  backendStatus?: BackendStatus,
  samplingServer?: SamplingCapableServer,
  onProgress?: ProgressCallback,
): Promise<StageResult<SearchOutput>> {
  const provider = await getSearchProvider();
  // fork: every transport comes through here, so `site:` and the advice on a
  // search without results behave the same on all of them.
  const lifted = liftSiteOperators(input);
  const r = await provider.search(lifted.input, {
    engines,
    router,
    backendStatus,
    samplingServer,
    onProgress,
  });
  if (!r.ok) return r;
  const data = adviseSearch(r.data, lifted.input, lifted.paths);
  if (lifted.input === input || typeof input.query !== 'string') return data === r.data ? r : { ok: true, data };
  return { ok: true, data: { ...data, query: input.query } };
}
