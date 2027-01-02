import type Database from 'better-sqlite3';
import { getDatabase } from './db.js';

export interface PaidUsageLimits {
  dailyMicroUsd: number;
  monthlyMicroUsd: number;
}

export type ReservePaidRequestResult =
  | { ok: true; day: string }
  | { ok: false; reason: 'daily_limit' | 'monthly_limit' | 'unavailable' };

export interface PaidUsage {
  todayMicroUsd: number;
  monthMicroUsd: number;
  requestsToday: number;
  requestsMonth: number;
}

interface UsageRow {
  todayMicroUsd: number;
  monthMicroUsd: number;
  requestsToday: number;
  requestsMonth: number;
}

function dayAndMonth(now: Date): { day: string; month: string } {
  const day = now.toISOString().slice(0, 10);
  return { day, month: day.slice(0, 7) };
}

function readUsage(db: Database.Database, engine: string, day: string, month: string): UsageRow {
  return db.prepare(`
    SELECT
      COALESCE(SUM(CASE WHEN day = ? THEN cost_microusd ELSE 0 END), 0) AS todayMicroUsd,
      COALESCE(SUM(cost_microusd), 0) AS monthMicroUsd,
      COALESCE(SUM(CASE WHEN day = ? THEN requests ELSE 0 END), 0) AS requestsToday,
      COALESCE(SUM(requests), 0) AS requestsMonth
    FROM fork_paid_usage
    WHERE engine = ? AND (day = ? OR substr(day, 1, 7) = ?)
  `).get(day, day, engine, day, month) as UsageRow;
}

/** Reserve a paid request in one immediate SQLite transaction. */
export function reservePaidRequest(
  engine: string,
  costMicroUsd: number,
  limits: PaidUsageLimits,
  now: Date = new Date(),
): ReservePaidRequestResult {
  try {
    const db = getDatabase();
    const { day, month } = dayAndMonth(now);
    const reserve = db.transaction((): ReservePaidRequestResult => {
      const usage = readUsage(db, engine, day, month);
      if (usage.todayMicroUsd + costMicroUsd > limits.dailyMicroUsd) {
        return { ok: false, reason: 'daily_limit' };
      }
      if (usage.monthMicroUsd + costMicroUsd > limits.monthlyMicroUsd) {
        return { ok: false, reason: 'monthly_limit' };
      }
      db.prepare(`
        INSERT INTO fork_paid_usage (engine, day, requests, cost_microusd)
        VALUES (?, ?, 1, ?)
        ON CONFLICT(engine, day) DO UPDATE SET
          requests = fork_paid_usage.requests + 1,
          cost_microusd = fork_paid_usage.cost_microusd + excluded.cost_microusd
      `).run(engine, day, costMicroUsd);
      return { ok: true, day };
    });
    return reserve.immediate();
  } catch {
    return { ok: false, reason: 'unavailable' };
  }
}

/** Best-effort refund; both counters are clamped at zero. */
export function refundPaidRequest(engine: string, day: string, costMicroUsd: number): void {
  try {
    getDatabase().prepare(`
      UPDATE fork_paid_usage
      SET requests = MAX(0, requests - 1),
          cost_microusd = MAX(0, cost_microusd - ?)
      WHERE engine = ? AND day = ?
    `).run(Math.max(0, costMicroUsd), engine, day);
  } catch {
    // A refund must never turn a search failure into a thrown error.
  }
}

export function paidUsage(engine: string, now: Date = new Date()): PaidUsage {
  const { day, month } = dayAndMonth(now);
  return readUsage(getDatabase(), engine, day, month);
}
