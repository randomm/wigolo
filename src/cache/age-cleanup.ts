import { getDatabase, isVecExtensionLoaded } from './db.js';
import { SqliteVecStore } from './sqlite-vec-store.js';
import { getConfig } from '../config.js';
import { createLogger } from '../logger.js';
import type Database from 'better-sqlite3';

const log = createLogger('cache');

// fork: opt-in, bounded age cleanup for the long-running serve/daemon process.
export const CACHE_CLEANUP_BATCH_SIZE = 100;
export const CACHE_CLEANUP_MAX_ROWS = 3000;
/** Rows one run may look at, so a run ends even when nothing is old. */
export const CACHE_CLEANUP_MAX_LOOKED_AT = 20_000;
export const CACHE_CLEANUP_FIRST_DELAY_MS = 5 * 60 * 1000;
export const CACHE_CLEANUP_INTERVAL_MS = 60 * 60 * 1000;

/** Where the next walk through url_cache starts. */
let nextId = 0;

/** Test-only. */
export function _resetCacheCleanupForTest(): void {
  nextId = 0;
}

interface UrlCleanupRow {
  id: number;
  normalized_url: string;
}

interface SearchCleanupRow {
  id: number;
}

function yieldToEventLoop(): Promise<void> {
  return new Promise<void>((resolve) => setImmediate(resolve));
}

async function deleteUrlBatch(db: Database.Database, rows: UrlCleanupRow[]): Promise<number> {
  const urls = rows.map((row) => row.normalized_url).filter(Boolean);
  if (urls.length > 0 && isVecExtensionLoaded()) {
    try {
      // The vector store is keyed by normalized URL, not url_cache.id.
      await new SqliteVecStore(db).delete(urls);
    } catch (err) {
      // Expiry must still proceed if an optional vector backend is broken.
      log.warn('cache age vector cleanup failed', {
        count: urls.length,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  const remove = db.transaction((ids: number[]): number => {
    const stmt = db.prepare('DELETE FROM url_cache WHERE id = ?');
    let changes = 0;
    for (const id of ids) changes += stmt.run(id).changes;
    return changes;
  });
  return remove(rows.map((row) => row.id));
}

function deleteSearchBatch(db: Database.Database, rows: SearchCleanupRow[]): number {
  const remove = db.transaction((ids: number[]): number => {
    const stmt = db.prepare('DELETE FROM search_cache WHERE id = ?');
    let changes = 0;
    for (const id of ids) changes += stmt.run(id).changes;
    return changes;
  });
  return remove(rows.map((row) => row.id));
}

/**
 * Delete only rows beyond the requested age. URL pages use fetched_at; search
 * rows use expires_at because an old but still-valid search result is not expired.
 * The returned promise never rejects: a cleanup problem must not reach the server.
 */
export async function cleanupCacheByAge(maxAgeDays?: number): Promise<number> {
  let count = 0;
  try {
    const days = maxAgeDays ?? getConfig().cacheMaxAgeDays;
    if (!(days > 0)) return 0;

    const db = getDatabase();
    const cutoff = (db.prepare(`SELECT datetime('now', '-' || ? || ' days') AS t`).get(days) as { t: string }).t;
    let remaining = CACHE_CLEANUP_MAX_ROWS;

    // fetched_at has no index, and reading it means reading past the row's page
    // text. So the table is walked by id in small windows, never in one query,
    // and the next run goes on where this one stopped.
    const window = db.prepare(`
      SELECT id, normalized_url, fetched_at FROM url_cache WHERE id > ? ORDER BY id LIMIT ?
    `);
    for (let looked = 0; remaining > 0 && looked < CACHE_CLEANUP_MAX_LOOKED_AT;) {
      const rows = window.all(nextId, CACHE_CLEANUP_BATCH_SIZE) as Array<UrlCleanupRow & { fetched_at: string }>;
      if (rows.length === 0) {
        nextId = 0;
        break;
      }
      looked += rows.length;
      const old = rows.filter((row) => row.fetched_at < cutoff).slice(0, remaining);
      if (old.length > 0) {
        count += await deleteUrlBatch(db, old);
        remaining -= old.length;
      }
      nextId = remaining > 0 ? rows[rows.length - 1].id : old[old.length - 1].id;
      await yieldToEventLoop();
    }

    while (remaining > 0) {
      const searchRows = db.prepare(`
        SELECT id FROM search_cache WHERE expires_at IS NOT NULL AND expires_at < ? LIMIT ?
      `).all(cutoff, Math.min(CACHE_CLEANUP_BATCH_SIZE, remaining)) as SearchCleanupRow[];
      if (searchRows.length === 0) break;

      count += deleteSearchBatch(db, searchRows);
      remaining -= searchRows.length;
      await yieldToEventLoop();
    }
  } catch (err) {
    log.warn('cache age cleanup failed', {
      error: err instanceof Error ? err.message : String(err),
    });
  }

  log.info('cache age cleanup deleted rows', { count });
  return count;
}

/** Start the daemon-only schedule. The returned function stops future runs. */
export function startCacheAgeCleanup(): () => void {
  let days: number;
  try {
    days = getConfig().cacheMaxAgeDays;
  } catch (err) {
    log.warn('cache age cleanup could not read configuration', {
      error: err instanceof Error ? err.message : String(err),
    });
    return () => {};
  }
  if (!(days > 0)) return () => {};

  let stopped = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const schedule = (delay: number): void => {
    if (stopped) return;
    timer = setTimeout(() => {
      void (async () => {
        if (stopped) return;
        try {
          await cleanupCacheByAge(days);
        } catch {
          // cleanupCacheByAge is non-throwing; keep this boundary defensive.
        } finally {
          if (!stopped) schedule(CACHE_CLEANUP_INTERVAL_MS);
        }
      })();
    }, delay);
    if (typeof timer.unref === 'function') timer.unref();
  };

  schedule(CACHE_CLEANUP_FIRST_DELAY_MS);
  return () => {
    stopped = true;
    if (timer !== undefined) clearTimeout(timer);
    timer = undefined;
  };
}
