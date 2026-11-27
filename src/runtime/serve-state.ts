import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, statSync, unlinkSync, utimesSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { config } from './config.js';

/**
 * Liveness record for the local query service. It lives in the OS temp directory
 * keyed by the index path, so a read-only vault is never written to, and every
 * vault still carries its own service identity.
 */
interface ServeState {
  pid: number;
  startedAt: string;
  endpoint: string;
}

export interface ServeStatus {
  running: boolean;
  pid?: number;
  endpoint?: string;
  startedAt?: string;
  heartbeat_age_seconds?: number;
  idle_timeout_minutes?: number;
}

const HEARTBEAT_STALE_SECONDS = 60;
const DEFAULT_IDLE_MINUTES = 30;

/** Stable per-index key shared by the pipe name and the state file name. */
function serveKey(): string {
  const key = process.platform === 'win32' ? config.dbPath.toLowerCase() : config.dbPath;
  return createHash('sha256').update(key).digest('hex').slice(0, 12);
}

function serveStatePath(): string {
  return path.join(os.tmpdir(), 'bmd-serve', `${serveKey()}.json`);
}

/**
 * The endpoint is a Windows named pipe derived from the index path, never a TCP
 * port. Other platforms get a filesystem socket in the OS temp directory so the
 * same code path stays usable for development.
 */
export function serveEndpoint(): string {
  if (process.platform === 'win32') return `\\\\.\\pipe\\bmd-${serveKey()}`;
  return path.join(os.tmpdir(), 'bmd-serve', `${serveKey()}.sock`);
}

/** Idle shutdown timeout; seconds win over minutes so tests can use a short one. */
export function serveIdleTimeoutMs(): number {
  const seconds = process.env.BMD_SERVE_IDLE_SECONDS;
  if (seconds !== undefined) {
    const value = Number(seconds);
    if (Number.isFinite(value) && value >= 1) return value * 1000;
  }
  const minutes = Number(process.env.BMD_SERVE_IDLE_MINUTES ?? DEFAULT_IDLE_MINUTES);
  const safeMinutes = Number.isFinite(minutes) && minutes > 0 ? minutes : DEFAULT_IDLE_MINUTES;
  return safeMinutes * 60_000;
}

function serveIdleTimeoutMinutes(): number {
  return Math.round(serveIdleTimeoutMs() / 60_000);
}

function readState(): ServeState | null {
  try {
    const parsed = JSON.parse(readFileSync(serveStatePath(), 'utf8')) as Partial<ServeState>;
    if (typeof parsed.pid !== 'number' || !Number.isInteger(parsed.pid) || parsed.pid <= 0) {
      return null;
    }
    return {
      pid: parsed.pid,
      startedAt: typeof parsed.startedAt === 'string' ? parsed.startedAt : '',
      endpoint: typeof parsed.endpoint === 'string' ? parsed.endpoint : serveEndpoint(),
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

export function readServeStatus(): ServeStatus {
  const state = readState();
  if (!state || !pidAlive(state.pid)) return { running: false };
  let age: number | undefined;
  try {
    age = Math.round((Date.now() - statSync(serveStatePath()).mtimeMs) / 1000);
  } catch {
    age = undefined;
  }
  return {
    running: age === undefined || age <= HEARTBEAT_STALE_SECONDS,
    pid: state.pid,
    endpoint: state.endpoint,
    startedAt: state.startedAt,
    heartbeat_age_seconds: age,
    idle_timeout_minutes: serveIdleTimeoutMinutes(),
  };
}

export function registerServe(endpoint: string): void {
  mkdirSync(path.dirname(serveStatePath()), { recursive: true });
  writeFileSync(
    serveStatePath(),
    JSON.stringify({
      pid: process.pid,
      startedAt: new Date().toISOString(),
      endpoint,
    } satisfies ServeState),
    'utf8',
  );
}

/** Touch the record so readers can tell a live service from a recycled PID. */
export function heartbeatServe(): void {
  try {
    const now = new Date();
    utimesSync(serveStatePath(), now, now);
  } catch {
    // The record was removed (e.g. by `serve --stop`); the service exits on its own.
  }
}

/**
 * Remove the record, but only one still naming the caller. A detached instance
 * that loses the pipe race must not delete the winner's record on its way out;
 * `serve --stop` passes the pid it intended to stop.
 */
export function unregisterServe(force = false): void {
  const state = readState();
  if (state && !force && state.pid !== process.pid) return;
  try {
    unlinkSync(serveStatePath());
  } catch {
    // Already gone.
  }
}

export function stopServe(): { stopped: boolean; pid?: number } {
  const state = readState();
  if (!state || !pidAlive(state.pid)) {
    unregisterServe(true);
    return { stopped: false };
  }
  try {
    process.kill(state.pid);
  } catch {
    // Fall through: the record is stale either way.
  }
  unregisterServe(true);
  return { stopped: true, pid: state.pid };
}

/**
 * Spawn `bmd serve --run` detached from this process. Returns immediately: the
 * child registers itself, so callers never wait for it to open the index.
 */
export function startDetachedServe(): { started: boolean; pid?: number; message: string } {
  const status = readServeStatus();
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
  const child = spawn(process.execPath, [entry, 'serve', '--run'], {
    detached: true,
    stdio: 'ignore',
    windowsHide: true,
    cwd: config.vaultPath,
    env: process.env,
  });
  child.unref();
  return { started: true, pid: child.pid, message: 'started in background' };
}
