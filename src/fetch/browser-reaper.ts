import { spawn, type ChildProcess } from 'node:child_process';
import { lstat, readdir, rm } from 'node:fs/promises';
import { readdirSync, readFileSync, rmSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createLogger } from '../logger.js';
import { sanitizedChildEnv } from '../util/child-env.js';

const log = createLogger('fetch');

/**
 * Keeps the browsers wigolo starts from outliving it, and clears the
 * temporary profiles an earlier crash left behind.
 *
 * A hard kill (SIGKILL, a crash, a closed terminal on Windows) runs no exit
 * handler, so the guard is a small process of its own: wigolo holds the write
 * end of its stdin, and the operating system closes that pipe however wigolo
 * ends. On end of input the reaper ends every browser still registered and
 * removes its profile, then exits. It runs only while a browser is registered.
 */

/** Temporary profile prefix that names this process as the owner. */
export function ownedProfilePrefix(): string {
  return `wigolo-installed-chrome-${process.pid}-`;
}

// mkdtemp appends six characters from [A-Za-z0-9].
const OWNED = /^wigolo-installed-chrome-(\d{1,10})-[A-Za-z0-9]{6}$/;
// Profiles from releases that did not name their owner (both browser rungs),
// and the sign-in import path's copies, which nothing removes.
const OWNERLESS = /^wigolo-(?:installed-chrome|cdp-direct|chrome)-[A-Za-z0-9]{6}$/;
const OWNERLESS_STALE_MS = 60 * 60 * 1000;

// Runs as `node -e`, so it is CommonJS and needs nothing from wigolo. Input is
// one JSON message per line: {op:'add',id,pid,dir} or {op:'del',id}.
const REAPER_SOURCE = String.raw`
'use strict';
const { execFileSync } = require('child_process');
const { readdirSync, readFileSync, rmSync } = require('fs');
const { basename, isAbsolute } = require('path');
const PROFILE = /^wigolo-installed-chrome-\d{1,10}-[A-Za-z0-9]{6}$/;
const live = new Map();
let buf = '';
let reaping = false;

function take(line) {
  let m;
  try { m = JSON.parse(line); } catch { return; }
  if (!m || typeof m !== 'object') return;
  if (m.op === 'add' && typeof m.dir === 'string' && isAbsolute(m.dir) && PROFILE.test(basename(m.dir))) {
    live.set(m.id, { pid: m.pid, dir: m.dir });
  } else if (m.op === 'del') {
    live.delete(m.id);
  }
}

// True when cmd names exactly this folder, not a longer path: as the profile
// switch, or as a path a helper process was handed.
function mentions(cmd, dir) {
  for (let i = cmd.indexOf(dir); i >= 0; i = cmd.indexOf(dir, i + 1)) {
    const next = cmd[i + dir.length];
    if (next === undefined || next === ' ' || next === '"' || next === '\0' || next === '/' || next === '\\') return true;
  }
  return false;
}

function processes() {
  const out = [];
  if (process.platform === 'win32') {
    const text = execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command',
      'Get-CimInstance Win32_Process | ForEach-Object { "$($_.ProcessId)|$($_.CommandLine)" }'],
      { encoding: 'utf8', windowsHide: true, timeout: 20000, maxBuffer: 64 * 1024 * 1024 });
    for (const line of text.split(/\r?\n/)) {
      const bar = line.indexOf('|');
      if (bar > 0) out.push({ pid: Number(line.slice(0, bar)), pgid: -1, cmd: line.slice(bar + 1) });
    }
    return out;
  }
  let names = null;
  try { names = readdirSync('/proc').filter((n) => /^\d+$/.test(n)); } catch {}
  if (names && names.length > 0) {
    for (const n of names) {
      try {
        const stat = readFileSync('/proc/' + n + '/stat', 'utf8');
        const pgid = Number(stat.slice(stat.lastIndexOf(')') + 2).split(' ')[2]);
        const cmd = readFileSync('/proc/' + n + '/cmdline', 'utf8');
        out.push({ pid: Number(n), pgid, cmd });
      } catch {}
    }
    return out;
  }
  const text = execFileSync('ps', ['-A', '-ww', '-o', 'pid=,pgid=,command='],
    { encoding: 'utf8', timeout: 20000, maxBuffer: 64 * 1024 * 1024 });
  for (const line of text.split('\n')) {
    const m = /^\s*(\d+)\s+(\d+)\s(.*)$/.exec(line);
    if (m) out.push({ pid: Number(m[1]), pgid: Number(m[2]), cmd: m[3] });
  }
  return out;
}

function kill(pid) {
  try { process.kill(pid, 'SIGKILL'); } catch {}
}

function reap() {
  if (reaping) return;
  reaping = true;
  const entries = [...live.values()];
  let procs = [];
  if (entries.length > 0) {
    try { procs = processes(); } catch {}
  }
  for (const { pid, dir } of entries) {
    const ours = procs.filter((p) => mentions(p.cmd, dir));
    if (process.platform === 'win32') {
      for (const p of ours) {
        try { execFileSync('taskkill', ['/pid', String(p.pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true, timeout: 10000 }); } catch {}
      }
    } else {
      // The launcher starts Chrome as leader of its own process group. A group
      // id is not reused while any member is alive, so a group led by the
      // guarded pid with a member on this profile is this browser's, helpers
      // that never name the profile included.
      if (Number.isInteger(pid) && pid > 1 && ours.some((p) => p.pgid === pid)) kill(-pid);
      for (const p of ours) kill(p.pid);
    }
    // A killed process writes nothing more; Windows may hold its files a
    // moment longer, which the retries cover.
    try { rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); } catch {}
  }
  process.exit(0);
}

process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk) => {
  buf += chunk;
  for (let nl = buf.indexOf('\n'); nl >= 0; nl = buf.indexOf('\n')) {
    take(buf.slice(0, nl));
    buf = buf.slice(nl + 1);
  }
});
// 'close' follows both end of input and a pipe error; an unhandled 'error'
// would end the reaper before it reaps.
process.stdin.on('error', () => {});
process.stdin.on('close', reap);
`;

interface Reaper {
  child: ChildProcess;
  ids: Set<number>;
}

let reaper: Reaper | null = null;
let nextId = 1;

function startReaper(): Reaper | null {
  let child: ChildProcess;
  try {
    child = spawn(process.execPath, ['-e', REAPER_SOURCE], {
      // Its own process group / console, so a Ctrl-C meant for wigolo does
      // not stop it before it has done its work.
      detached: true,
      stdio: ['pipe', 'ignore', 'ignore'],
      windowsHide: true,
      // In the packaged binary the executable runs the bundled app unless
      // told to act as plain Node; this keeps `-e` working there.
      env: { ...sanitizedChildEnv({ stripProxy: true }), PKG_EXECPATH: 'PKG_INVOKE_NODEJS' },
    });
  } catch (err) {
    log.warn('browser guard could not start; a hard kill may leave a browser running', {
      error: err instanceof Error ? err.message : String(err),
    });
    return null;
  }
  const r: Reaper = { child, ids: new Set() };
  const lost = (why: string) => {
    if (reaper !== r) return;
    reaper = null;
    if (r.ids.size > 0) log.warn('browser guard ended early; a hard kill may leave a browser running', { why });
  };
  child.on('error', (err) => lost(err.message));
  child.on('exit', (code, sig) => lost(`exit ${code ?? sig}`));
  child.stdin?.on('error', (err) => lost(err.message));
  // The process may not keep wigolo running. Its stdin pipe is write-only and
  // holds the event loop only while a write is pending.
  child.unref();
  return r;
}

function send(r: Reaper, msg: Record<string, unknown>): void {
  r.child.stdin?.write(JSON.stringify(msg) + '\n');
}

/**
 * Puts a browser under the guard: if wigolo ends before `release` is called,
 * the reaper ends every process running on `profileDir` and removes it. Call
 * `release` once the browser is stopped and its profile removed. Never throws.
 */
export function guardBrowser(pid: number, profileDir: string): () => void {
  reaper ??= startReaper();
  const r = reaper;
  if (!r) return () => {};
  const id = nextId++;
  r.ids.add(id);
  send(r, { op: 'add', id, pid, dir: profileDir });
  return () => {
    if (!r.ids.delete(id) || reaper !== r) return;
    send(r, { op: 'del', id });
    if (r.ids.size === 0) {
      reaper = null;
      r.child.stdin?.end();
    }
  };
}

/** Process id of the running reaper, or null when no browser is guarded. */
export function activeReaperPid(): number | null {
  return reaper?.child.pid ?? null;
}

function ownerAlive(pid: number): boolean {
  if (pid < 1) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    // EPERM: the process exists but belongs to someone else.
    return (err as NodeJS.ErrnoException).code === 'EPERM';
  }
}

async function isStale(path: string, name: string, now: number): Promise<boolean> {
  const owned = OWNED.exec(name);
  if (owned) return !ownerAlive(Number(owned[1]));
  if (!OWNERLESS.test(name)) return false;
  try {
    return now - (await lstat(path)).mtimeMs >= OWNERLESS_STALE_MS;
  } catch {
    return false;
  }
}

/**
 * Removes the temporary browser profiles in `root` that no running wigolo
 * owns: a named owner that is gone, or no owner and older than an hour.
 * Returns the folders removed. Never throws.
 */
export async function sweepStaleProfiles(root: string, now = Date.now()): Promise<string[]> {
  let entries;
  try {
    entries = await readdir(root, { withFileTypes: true });
  } catch {
    return [];
  }
  const removed: string[] = [];
  for (const entry of entries) {
    // isDirectory() is false for a link, so a link is never followed.
    if (!entry.name.startsWith('wigolo-') || !entry.isDirectory()) continue;
    const path = join(root, entry.name);
    if (!(await isStale(path, entry.name, now))) continue;
    try {
      await rm(path, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
      removed.push(path);
    } catch (err) {
      log.debug('could not remove a stale temporary browser profile', {
        dir: path,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }
  if (removed.length > 0) log.info('removed temporary browser profiles left by an earlier run', { count: removed.length });
  return removed;
}

const sweeps = new Map<string, Promise<string[]>>();

/** `sweepStaleProfiles` at most once per folder per process. */
export function sweepStaleProfilesOnce(root: string = tmpdir()): Promise<string[]> {
  let p = sweeps.get(root);
  if (!p) {
    p = sweepStaleProfiles(root);
    sweeps.set(root, p);
  }
  return p;
}

// ---------------------------------------------------------------------------
// Boot orphan kill (fork — scaling Phase 0, Task 0.4c, re-anchored for the
// reaper model). The browser rungs spawn Chrome `detached: true` (own process
// group) and the guardBrowser reaper tears them down when our stdin pipe
// closes. If the REAPER itself dies (its lost() path) while wigolo was
// SIGKILLed before that, the Chrome group survives reparented to init —
// sweepStaleProfilesOnce only deletes the profile dir, never the live process.
// This sweep SIGKILLs such orphans: a process whose --user-data-dir basename
// is one of our owned/ownerless profile markers AND whose parent is init
// (truly reparented — a live rung's child still has its launcher as parent,
// so concurrent launches are never touched). Once per process, at boot.
// ---------------------------------------------------------------------------

/** Injectable seam for the orphan sweep — pure in tests, /proc-backed in prod. */
export interface OrphanSweepDeps {
  /** All live PIDs (prod: numeric /proc entries). */
  listPids: () => number[];
  /** Process cmdline (NULs → spaces), or null when unreadable/gone. */
  readCmdline: (pid: number) => string | null;
  /** Parent PID, or null when unreadable/gone. */
  readPpid: (pid: number) => number | null;
  /** Signal one PID (negative = process group; prod: real process.kill). */
  kill: (pid: number, signal: NodeJS.Signals) => void;
  /** Basenames of leftover profile dirs in the tmp dir (optional; prod: readdir). */
  listProfileDirs?: () => string[];
  /** Remove one profile dir by BASENAME (optional; prod: rmSync, revalidated). */
  removeProfileDir?: (name: string) => void;
}

function basenameOf(path: string): string {
  return path.split('/').pop() ?? path;
}

// Sweep acceptance: our rung-owned profile basenames. Looser than OWNED/
// OWNERLESS (which pin mkdtemp's exact six chars for the DIR reaper) so a
// profile named under either generation of mkdtemp is still reaped — safety
// comes from the anchored prefix + no-separator guarantees, not exact length.
const OUR_PROFILE = /^(?:wigolo-installed-chrome-\d{1,10}|wigolo-(?:installed-chrome|cdp-direct|chrome))-[A-Za-z0-9][A-Za-z0-9._-]*$/;

/** Is this profile-dir basename one ours (owned-with-dead-owner or ownerless)? */
function isOurProfileName(name: string): boolean {
  return OUR_PROFILE.test(name);
}

export function sweepOrphanBrowsers(deps: OrphanSweepDeps, selfPid: number): number[] {
  const killed: number[] = [];
  // Profile dirs referenced by ANY live process — so dir cleanup can never
  // yank a profile out from under a running Chrome (orphan or not).
  const inUseDirs = new Set<string>();
  let pids: number[];
  try {
    pids = deps.listPids();
  } catch {
    return killed;
  }
  for (const pid of pids) {
    // pid 1 (init) and our own PID are never candidates.
    if (!Number.isInteger(pid) || pid <= 1 || pid === selfPid) continue;
    let cmdline: string | null = null;
    try {
      cmdline = deps.readCmdline(pid);
    } catch {
      continue;
    }
    if (!cmdline || !cmdline.includes('--user-data-dir=')) continue;
    const dirMatch = cmdline.match(/--user-data-dir=(\S+)/);
    if (!dirMatch || !isOurProfileName(basenameOf(dirMatch[1]))) continue;
    let ppid: number | null = null;
    try {
      ppid = deps.readPpid(pid);
    } catch {
      continue;
    }
    // A dir referenced by a process with a LIVE parent stays protected. An
    // orphan's own dir does NOT — we are about to kill it, and the point is to
    // reap that dir. (Unreadable ppid → treat as live, conservative.)
    if (dirMatch && ppid !== 1) inUseDirs.add(basenameOf(dirMatch[1]));
    // Only truly reparented (ppid == init) processes are orphans. Anything
    // with a live parent belongs to a running process — never signal it.
    if (ppid !== 1) continue;
    // Group-first: the orphan was spawned detached, so its PGID is its own
    // PID and kill(-pid) reaps reparented renderer/GPU children in one shot.
    // Fall back to the plain pid when the group signal fails.
    let signalled = false;
    try {
      // Group-first: our browsers are launch-detached group leaders, so
      // PGID === PID and the group kill catches their renderer children.
      // A non-detached ancestor (PGID !== PID) would signal siblings outside
      // the scan — bounded in practice by the ppid==1 + profile-marker match,
      // which only ever selects our launch's reparented process tree.
      deps.kill(-pid, 'SIGKILL');
      signalled = true;
    } catch {
      // group kill failed — try the pid itself below
    }
    if (!signalled) {
      try {
        deps.kill(pid, 'SIGKILL');
        signalled = true;
      } catch {
        // Already gone between scan and signal — nothing to do.
      }
    }
    if (signalled) killed.push(pid);
  }
  // Reap leftover profile dirs (the disk leak a killed browser leaves behind),
  // skipping any still referenced by a live process and anything whose name
  // could smuggle a path.
  if (deps.listProfileDirs && deps.removeProfileDir) {
    let dirs: string[] = [];
    try {
      dirs = deps.listProfileDirs();
    } catch {
      dirs = [];
    }
    for (const dir of dirs) {
      if (!isOurProfileName(dir) || dir.includes('/') || dir.includes('..')) continue;
      if (inUseDirs.has(dir)) continue;
      try {
        deps.removeProfileDir(dir);
      } catch {
        // Best-effort hygiene; a still-held dir gets another chance next boot.
      }
    }
  }
  return killed;
}

function realOrphanSweepDeps(): OrphanSweepDeps {
  return {
    listPids: () => {
      try {
        return readdirSync('/proc').filter((n) => /^\d+$/.test(n)).map(Number);
      } catch {
        return [];
      }
    },
    readCmdline: (pid) => {
      try {
        return readFileSync(`/proc/${pid}/cmdline`, 'utf8').replaceAll('\0', ' ');
      } catch {
        return null;
      }
    },
    readPpid: (pid) => {
      try {
        // comm may contain spaces/parens — split AFTER the last ')'.
        const stat = readFileSync(`/proc/${pid}/stat`, 'utf8');
        const close = stat.lastIndexOf(')');
        const ppid = Number(stat.slice(close + 2).split(' ')[1]);
        return Number.isFinite(ppid) ? ppid : null;
      } catch {
        return null;
      }
    },
    kill: (pid, signal) => {
      process.kill(pid, signal);
    },
    listProfileDirs: () => {
      try {
        return readdirSync(tmpdir()).filter((n) => n.startsWith('wigolo-') && isOurProfileName(n));
      } catch {
        return [];
      }
    },
    removeProfileDir: (name) => {
      // Revalidate at the boundary: only a marker-shaped flat name is ever
      // joined onto the tmp dir (no traversal, no absolute paths).
      if (!isOurProfileName(name) || name.includes('/') || name.includes('..')) return;
      try {
        rmSync(join(tmpdir(), name), { recursive: true, force: true });
      } catch {
        // Best-effort.
      }
    },
  };
}

let _testOrphanSweepDeps: OrphanSweepDeps | undefined;
/** Test-only override for the orphan-sweep deps. `undefined` → real /proc path. */
export function _setOrphanSweepDepsForTests(deps: OrphanSweepDeps | undefined): void {
  _testOrphanSweepDeps = deps;
}

let orphanSweepAttempted = false;
/** Test-only: re-arm the once-per-process sweep gate. */
export function _resetOrphanSweepForTests(): void {
  orphanSweepAttempted = false;
}

/** Boot-time orphan kill, once per process. Hygiene only — never throws. */
export function sweepOrphanBrowsersOnce(): void {
  if (orphanSweepAttempted) return;
  orphanSweepAttempted = true;
  try {
    // Under a test runner never touch real processes unless a fake is injected.
    if (!_testOrphanSweepDeps && process.env.VITEST) return;
    if (!_testOrphanSweepDeps && !existsSync('/proc')) return; // non-Linux
    sweepOrphanBrowsers(_testOrphanSweepDeps ?? realOrphanSweepDeps(), process.pid);
  } catch {
    // Hygiene only — a failing sweep must never break the server boot.
  }
}
