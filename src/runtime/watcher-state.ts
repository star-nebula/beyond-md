import { spawn } from 'node:child_process';
import { readFileSync, statSync, unlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { config } from './config.js';

/**
 * Liveness record for the background watcher. It lives next to the index
 * (`.bmd.db-watch.json`, covered by the `.bmd.db*` ignore rule), so each vault
 * carries its own daemon identity and tests never see a shared one.
 */
export interface WatcherState {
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

export function watcherStatePath(): string {
  return `${config.dbPath}-watch.json`;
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
  const entry = process.argv[1];
  if (!entry) return { started: false, message: 'cannot locate the CLI entry to spawn' };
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
