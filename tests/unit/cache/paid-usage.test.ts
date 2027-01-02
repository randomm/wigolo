import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  closeDatabase,
  getDatabase,
  initDatabase,
} from '../../../src/cache/db.js';
import { _resetMigrationGuard } from '../../../src/cache/migrations/runner.js';
import {
  paidUsage,
  refundPaidRequest,
  reservePaidRequest,
} from '../../../src/cache/paid-usage.js';

const limits = { dailyMicroUsd: 100_000, monthlyMicroUsd: 1_000_000 };
const day = new Date('2027-01-02T12:00:00.000Z');

describe('paid usage ledger', () => {
  beforeEach(() => {
    _resetMigrationGuard();
    initDatabase(':memory:');
  });

  afterEach(() => {
    closeDatabase();
  });

  it('installs fork-002 after fork-001 with the ledger schema', () => {
    const db = getDatabase();
    const names = (db.prepare('SELECT name FROM schema_migrations ORDER BY rowid').all() as Array<{ name: string }>)
      .map((row) => row.name);
    expect(names.indexOf('fork-002-paid-usage')).toBe(names.indexOf('fork-001-raw-bodies-marker') + 1);
    const columns = db.pragma('table_info(fork_paid_usage)') as Array<{ name: string }>;
    expect(columns.map((column) => column.name)).toEqual(['engine', 'day', 'requests', 'cost_microusd']);
  });

  it('reserves atomically and reports day and UTC month totals', () => {
    expect(reservePaidRequest('kagi', 12_000, limits, day)).toEqual({ ok: true, day: '2027-01-02' });
    reservePaidRequest('kagi', 6_000, limits, new Date('2027-01-01T12:00:00.000Z'));

    expect(paidUsage('kagi', day)).toEqual({
      todayMicroUsd: 12_000,
      monthMicroUsd: 18_000,
      requestsToday: 1,
      requestsMonth: 2,
    });
  });

  it('rolls the month over at UTC midnight', () => {
    reservePaidRequest('kagi', 5_000, limits, new Date('2027-01-01T00:00:00.000Z'));
    reservePaidRequest('kagi', 6_000, limits, new Date('2027-01-31T23:59:59.999Z'));
    reservePaidRequest('kagi', 7_000, limits, new Date('2027-02-01T00:00:00.000Z'));

    expect(paidUsage('kagi', new Date('2027-02-01T00:00:00.000Z'))).toEqual({
      todayMicroUsd: 7_000,
      monthMicroUsd: 7_000,
      requestsToday: 1,
      requestsMonth: 1,
    });
    expect(paidUsage('kagi', new Date('2027-01-31T23:59:59.999Z')).monthMicroUsd).toBe(11_000);
  });

  it('allows an exact-limit reservation and refuses the next one', () => {
    const exact = { dailyMicroUsd: 12_000, monthlyMicroUsd: 12_000 };
    expect(reservePaidRequest('kagi', 12_000, exact, day).ok).toBe(true);
    expect(reservePaidRequest('kagi', 12_000, exact, day)).toEqual({
      ok: false,
      reason: 'daily_limit',
    });

    const monthly = { dailyMicroUsd: 100_000, monthlyMicroUsd: 12_000 };
    expect(reservePaidRequest('other', 12_000, monthly, day).ok).toBe(true);
    expect(reservePaidRequest('other', 1, monthly, day)).toEqual({
      ok: false,
      reason: 'monthly_limit',
    });
  });

  it('does not overspend when two reservations compete for the last slot', async () => {
    const lastSlot = { dailyMicroUsd: 12_000, monthlyMicroUsd: 100_000 };
    const results = await Promise.all([
      reservePaidRequest('kagi', 12_000, lastSlot, day),
      reservePaidRequest('kagi', 12_000, lastSlot, day),
    ]);

    expect(results.filter((r) => r.ok)).toHaveLength(1);
    expect(results.filter((r) => !r.ok)).toEqual([{ ok: false, reason: 'daily_limit' }]);
    expect(paidUsage('kagi', day).todayMicroUsd).toBe(12_000);
  });

  it('refunds cost and requests without going below zero or throwing', () => {
    reservePaidRequest('kagi', 12_000, limits, day);
    expect(() => refundPaidRequest('kagi', '2027-01-02', 20_000)).not.toThrow();
    expect(paidUsage('kagi', day)).toMatchObject({ todayMicroUsd: 0, requestsToday: 0 });
    expect(() => refundPaidRequest('kagi', '2027-01-02', 12_000)).not.toThrow();
    expect(paidUsage('kagi', day).todayMicroUsd).toBe(0);
  });

  it('fails closed when the database is unavailable', () => {
    closeDatabase();
    expect(reservePaidRequest('kagi', 12_000, limits, day)).toEqual({
      ok: false,
      reason: 'unavailable',
    });
    expect(() => refundPaidRequest('kagi', '2027-01-02', 12_000)).not.toThrow();
  });
});
