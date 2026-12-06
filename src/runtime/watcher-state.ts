import { spawn } from 'node:child_process';
import { existsSync, readFileSync, statSync, unlinkSync, utimesSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { config } from './config.js';

/**
 * Liveness record for the background watcher. It lives next to the index
 * (`.bmd.db-watch.json`, covered by the `.bmd.db*` ignore rule), so each vault
 * carries its own daemon identity and tests never see a shared one.
 */
interface WatcherState {
  pid: number;
  startedAt: string;
}

export interface WatcherStatus {
  running: boolean;
  pid?: number;
  startedAt?: string;
  heartbeat_age_seconds?: number;
}

const HEARTBEAT_STALE_SECONDS = 60;

/**
 * After a spawn attempt, queries wait this long before trying again. A watcher
 * that dies within one heartbeat-stale window (60s) is telling us the
 * environment cannot keep one alive — re-spawning on every query would turn a
 * broken setup into a process storm. Tests shorten this via
 * `BMD_WATCH_RETRY_SECONDS` (same opt-out pattern as `BMD_SERVE_IDLE_SECONDS`).
 */
const DEFAULT_SPAWN_RETRY_SECONDS = 60;

function watcherStatePath(): string {
  return `${config.dbPath}-watch.json`;
}

/** Throttle record, same `.bmd.db*` family as the watcher state itself. */
function watcherSpawnAttemptPath(): string {
  return `${config.dbPath}-watch-spawn.json`;
}

function spawnRetryMs(): number {
  const seconds = Number(process.env.BMD_WATCH_RETRY_SECONDS);
  if (Number.isFinite(seconds) && seconds >= 1) return seconds * 1000;
  return DEFAULT_SPAWN_RETRY_SECONDS * 1000;
}

function lastSpawnAttemptMs(): number | null {
  try {
    const parsed = JSON.parse(readFileSync(watcherSpawnAttemptPath(), 'utf8')) as {
      lastAttemptMs?: unknown;
    };
    return typeof parsed.lastAttemptMs === 'number' ? parsed.lastAttemptMs : null;
  } catch {
    return null;
  }
}

function markSpawnAttempt(): void {
  try {
    writeFileSync(watcherSpawnAttemptPath(), JSON.stringify({ lastAttemptMs: Date.now() }), 'utf8');
  } catch {
    // A vault we cannot write to cannot host a watcher anyway; the next query
    // simply re-checks liveness without the throttle.
  }
}

function readState(): WatcherState | null {
  try {
    const parsed = JSON.parse(readFileSync(watcherStatePath(), 'utf8')) as Partial<WatcherState>;
    if (typeof parsed.pid !== 'number' || !Number.isInteger(parsed.pid) || parsed.pid <= 0) {
      return null;
    }
    return {
      pid: parsed.pid,
      startedAt: typeof parsed.startedAt === 'string' ? parsed.startedAt : '',
    };
  } catch {
    return null;
  }
}

function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    // EPERM means the process exists but belongs to another user.
    return (err as NodeJS.ErrnoException).code === 'EPERM';
  }
}

export function readWatcherStatus(): WatcherStatus {
  const state = readState();
  if (!state || !pidAlive(state.pid)) return { running: false };
  let age: number | undefined;
  try {
    age = Math.round((Date.now() - statSync(watcherStatePath()).mtimeMs) / 1000);
  } catch {
    age = undefined;
  }
  return {
    running: age === undefined || age <= HEARTBEAT_STALE_SECONDS,
    pid: state.pid,
    startedAt: state.startedAt,
    heartbeat_age_seconds: age,
  };
}

export function registerWatcher(pid: number): void {
  writeFileSync(
    watcherStatePath(),
    JSON.stringify({ pid, startedAt: new Date().toISOString() } satisfies WatcherState),
    'utf8',
  );
}

/** Touch the record so readers can tell a live watcher from a recycled PID. */
export function heartbeatWatcher(): void {
  try {
    const now = new Date();
    utimesSync(watcherStatePath(), now, now);
  } catch {
    // The record was removed (e.g. by `watch --stop`); the watcher exits on its own lease loss.
  }
}

export function unregisterWatcher(): void {
  try {
    unlinkSync(watcherStatePath());
  } catch {
    // Already gone.
  }
}

export function stopWatcher(): { stopped: boolean; pid?: number } {
  const state = readState();
  if (!state || !pidAlive(state.pid)) {
    unregisterWatcher();
    return { stopped: false };
  }
  try {
    process.kill(state.pid);
  } catch {
    // Fall through: the record is stale either way.
  }
  unregisterWatcher();
  return { stopped: true, pid: state.pid };
}

/**
 * Spawn `bmd watch` detached from this process. Returns immediately: the child
 * registers itself, so callers never wait for the first index pass.
 */
export function startDetachedWatcher(): { started: boolean; pid?: number; message: string } {
  const status = readWatcherStatus();
  if (status.running) {
    return {
      started: false,
      pid: status.pid,
      message: `already running (pid ${String(status.pid)})`,
    };
  }
  const entry = process.argv[1] ? path.resolve(process.argv[1]) : undefined;
  // Running from sources needs tsx; the detached child would not resolve it.
  if (!entry || entry.endsWith('.ts'))
    return { started: false, message: 'cannot locate the compiled CLI entry to spawn' };
  const child = spawn(process.execPath, [entry, 'watch'], {
    detached: true,
    stdio: 'ignore',
    windowsHide: true,
    cwd: config.vaultPath,
    env: process.env,
  });
  child.unref();
  return { started: true, pid: child.pid, message: 'started in background' };
}

/**
 * Make sure a background watcher is keeping the index fresh, as a side effect of
 * a query. Mirror of `requestServiceSearch`'s auto-start (src/transports/
 * serve-client.ts): quiet on every failure, never awaited to completion, and
 * free when nothing needs doing — `readWatcherStatus` is one small JSON read
 * plus a `kill(pid, 0)`, so running it before every query costs nothing.
 *
 * A spawn attempt is throttled through `.bmd.db-watch-spawn.json`: if the
 * watcher dies again inside the retry window, queries do not storm the machine
 * with new processes.
 *
 * The spawn condition does not require the database to exist: a fresh vault
 * (no `.bmd.db` yet) spawns too, as long as it holds indexable files, so the
 * first query kicks off the initial index instead of skipping it. Whether the
 * vault is worth a watcher at all is the caller's judgement, passed in as the
 * `shouldSpawn` callback: deciding that means walking the vault's indexable
 * sources, and that walk lives below the storage boundary this module must not
 * cross. The callback only runs for a fresh vault, so established vaults never
 * pay for it. `started` reports whether *this*
 * call spawned the watcher and `firstRun` whether the vault had no database
 * yet — the search path uses both to wait for that first index (existing
 * databases never wait, whatever the outcome here).
 */
export interface WatcherSpawnOutcome {
  /** This call actually spawned a detached watcher. */
  started: boolean;
  /** The vault had no `.bmd.db` when this call ran. */
  firstRun: boolean;
}

const WATCHER_NOT_STARTED: WatcherSpawnOutcome = { started: false, firstRun: false };

export async function ensureWatcherRunningForSearch(
  shouldSpawn: () => boolean | Promise<boolean>,
): Promise<WatcherSpawnOutcome> {
  if (process.env.BMD_WATCH_DISABLED === '1') return WATCHER_NOT_STARTED;
  const firstRun = !existsSync(config.dbPath);
  if (firstRun && !(await shouldSpawn())) return WATCHER_NOT_STARTED;
  try {
    if (readWatcherStatus().running) return { started: false, firstRun };
    const last = lastSpawnAttemptMs();
    if (last !== null && Date.now() - last < spawnRetryMs()) return { started: false, firstRun };
    markSpawnAttempt();
    const result = startDetachedWatcher();
    return { started: result.started, firstRun };
  } catch {
    // The query itself must never pay for the watcher — any failure here stays
    // silent and the search proceeds exactly as it would have without this.
    return WATCHER_NOT_STARTED;
  }
}
