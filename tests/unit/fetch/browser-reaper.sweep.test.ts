import { describe, it, expect, vi } from 'vitest';
import {
  sweepOrphanBrowsers,
  sweepOrphanBrowsersOnce,
  _setOrphanSweepDepsForTests,
  _resetOrphanSweepForTests,
  type OrphanSweepDeps,
} from '../../../src/fetch/browser-reaper.js';

/**
 * Boot orphan sweep (Phase 0, Task 0.4(c)). The raw-CDP rung spawns Chrome
 * `detached: true` (own process group) and tears it down in a `finally`. When
 * wigolo itself is SIGKILLed — the OOM killer is exactly the Phase 0 pressure
 * regime — that finally never runs, and every group it had spawned survives as
 * an orphan holding a profile dir and (under load) hundreds of MB each, across
 * restarts. The sweep finds processes whose cmdline carries our unique
 * `--user-data-dir=<tmp>/wigolo-cdp-direct-*` marker AND whose parent is init
 * (ppid 1 — i.e. truly reparented, never a live rung's child of this process),
 * and SIGKILLs them. It runs ONCE per process, on first use of the rung.
 */

function proc(cmdline: string, ppid: number): { cmdline: string; ppid: number } {
  return { cmdline, ppid };
}

const OUR_MARKER = '--user-data-dir=/tmp/wigolo-cdp-direct-abc123';

function fakeSweep(
  procs: Record<number, { cmdline: string; ppid: number }>,
  selfPid: number,
  opts?: { groupKillFails?: boolean; profileDirs?: string[] },
) {
  const killed: Array<{ pid: number; signal: string }> = [];
  const removed: string[] = [];
  const deps: OrphanSweepDeps = {
    listPids: () => Object.keys(procs).map(Number),
    readCmdline: (pid) => procs[pid]?.cmdline ?? null,
    readPpid: (pid) => procs[pid]?.ppid ?? null,
    kill: (pid, signal) => {
      if (pid < 0 && opts?.groupKillFails) throw new Error('ESRCH (no group)');
      killed.push({ pid, signal: String(signal) });
    },
    listProfileDirs: () => opts?.profileDirs ?? [],
    removeProfileDir: (name) => {
      removed.push(name);
    },
  };
  return { deps, killed, removed };
}

describe('browser-reaper boot orphan sweep (Task 0.4c, reaper-anchored)', () => {
  it('kills only our orphaned (reparented-to-init) chrome processes', () => {
    const { deps, killed } = fakeSweep(
      {
        1: proc('/init', 0),
        100: proc('node /app/dist/index.js', 99), // unrelated process
        201: proc(`/usr/bin/chrome ${OUR_MARKER} --type=zygote`, 1), // OURS, orphaned
        202: proc(`/usr/bin/chrome ${OUR_MARKER} --type=renderer`, 1), // OURS, orphaned child
        203: proc('/usr/bin/chrome --user-data-dir=/home/u/genuine-profile', 1), // not ours
        204: proc(`/usr/bin/chrome ${OUR_MARKER} --type=gpu-process`, 100), // ours but LIVE parent — never touch
      },
      100,
    );
    const killedPids = sweepOrphanBrowsers(deps, 100);
    expect(killedPids.sort()).toEqual([201, 202]);
    // Group-first: the orphan is detached, so its PGID is its own PID and the
    // negative pid reaches reparented renderer/GPU children too.
    expect(killed).toEqual([
      { pid: -201, signal: 'SIGKILL' },
      { pid: -202, signal: 'SIGKILL' },
    ]);
  });

  it('falls back to a plain pid kill when the group kill fails', () => {
    const { deps, killed } = fakeSweep(
      { 201: proc(`/usr/bin/chrome ${OUR_MARKER}`, 1) },
      100,
      { groupKillFails: true },
    );
    expect(sweepOrphanBrowsers(deps, 100)).toEqual([201]);
    expect(killed).toEqual([{ pid: 201, signal: 'SIGKILL' }]); // fallback on the plain pid
  });

  it('removes orphaned profile dirs but never one still referenced by a live process', () => {
    const { deps, removed } = fakeSweep(
      {
        201: proc('/usr/bin/chrome --user-data-dir=/tmp/wigolo-cdp-direct-dead', 1),
        204: proc('/usr/bin/chrome --user-data-dir=/tmp/wigolo-cdp-direct-live --type=renderer', 100),
      },
      100,
      {
        profileDirs: [
          'wigolo-cdp-direct-dead',
          'wigolo-cdp-direct-live',
          'not-ours',
          'wigolo-cdp-direct-../escape', // path-traversal attempt must be ignored
        ],
      },
    );
    sweepOrphanBrowsers(deps, 100);
    expect(removed).toEqual(['wigolo-cdp-direct-dead']);
  });

  it('skips itself, init, and unreadable /proc entries; never throws', () => {
    const procs: Record<number, { cmdline: string; ppid: number }> = {
      1: proc('/init', 0),
      50: proc(`/usr/bin/chrome ${OUR_MARKER}`, 1), // == selfPid, must be skipped
      51: proc(`/usr/bin/chrome ${OUR_MARKER}`, 1), // killed
    };
    const deps: OrphanSweepDeps = {
      listPids: () => [1, 50, 51, 52, 53],
      readCmdline: (pid) => {
        if (pid === 52) throw new Error('EACCES'); // vanished mid-scan
        if (pid === 53) return null; // unreadable
        return procs[pid]?.cmdline ?? '';
      },
      readPpid: (pid) => procs[pid]?.ppid ?? 1,
      kill: () => {},
    };
    expect(() => sweepOrphanBrowsers(deps, 50)).not.toThrow();
    expect(sweepOrphanBrowsers(deps, 50)).toEqual([51]);
  });

  it('a sweep failure never breaks boot, and runs at most once per process', () => {
    const h = fakeSweep({ 201: proc(`/usr/bin/chrome ${OUR_MARKER} --type=zygote`, 1) }, 1);
    let listCalls = 0;
    const countingDeps: OrphanSweepDeps = {
      ...h.deps,
      listPids: () => {
        listCalls++;
        return h.deps.listPids();
      },
    };
    _setOrphanSweepDepsForTests(countingDeps);
    _resetOrphanSweepForTests();
    try {
      sweepOrphanBrowsersOnce(); // boot call 1
      sweepOrphanBrowsersOnce(); // boot call 2 — the gate keeps it inert
      expect(listCalls).toBe(1); // swept once, not per call
      expect(h.killed.map((k) => Math.abs(k.pid))).toContain(201);
    } finally {
      _setOrphanSweepDepsForTests(undefined);
      _resetOrphanSweepForTests();
    }
    // a throwing /proc seam must never propagate out of boot
    _resetOrphanSweepForTests();
    _setOrphanSweepDepsForTests({ ...h.deps, listPids: () => { throw new Error('proc gone'); } });
    try {
      expect(() => sweepOrphanBrowsersOnce()).not.toThrow();
    } finally {
      _setOrphanSweepDepsForTests(undefined);
      _resetOrphanSweepForTests();
    }
  });
});
