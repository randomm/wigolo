import { createLogger } from '../logger.js';
import type { SearchEngine } from '../types.js';
import { getGeneralEngines } from './core/verticals/general.js';
import { restRemainingMs } from './core/engine-ledger.js';

const log = createLogger('search');

// fork: the direct pool used by research, agent, find_similar and the hybrid
// path. It is derived from the general roster so every engine arrives already
// wrapped with the health ledger's retry, pacing and breaker, and so plugin
// entries and the operator disable list apply. Bare engines skipped all of that
// and kept calling an engine that was resting after a challenge.
// Opt-in, last-resort, secondary, disabled and partial-index entries are left to
// the core vertical roster; the direct pool is the everyday default set.
export function buildDirectEnginePool(label: string): SearchEngine[] {
  const pool = getGeneralEngines()
    .filter((e) => !e.optIn && !e.lastResort && !e.secondary && !e.disabled && !e.partialIndex)
    .map((e) => e.engine);
  log.debug('direct engine pool built', { label, engines: pool.map((e) => e.name) });
  return pool;
}

// fork: a fan-out of `count` engines takes the live ones first. A resting
// engine answers every call with BreakerOpenError, so it only gets a slot when
// there are not enough live engines. Roster order is kept within each group.
export function pickLiveEngines(engines: SearchEngine[], count: number, now = Date.now()): SearchEngine[] {
  const live = engines.filter((e) => restRemainingMs(e.name, now) <= 0);
  const resting = engines.filter((e) => restRemainingMs(e.name, now) > 0);
  return [...live, ...resting].slice(0, count);
}
