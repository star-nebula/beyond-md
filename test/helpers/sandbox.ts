import {
  appendFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';

/**
 * Per-process scratch space for tests.
 *
 * Every test process gets one root, `tmpdir()/ohs-run-<pid>`, and every temporary
 * vault, corpus, or fixture directory is created inside it. `config.dbPath` is
 * derived from `OBSIDIAN_VAULT_PATH` (src/runtime/config.ts), and the query
 * service endpoint and state file are derived from `config.dbPath`
 * (src/runtime/serve-state.ts), so a unique vault per process also gives a
 * unique named pipe on Windows and a unique socket/state file elsewhere.
 *
 * The root is tracked through `OHS_SANDBOX_ROOT` rather than a module variable:
 * `vi.resetModules()` re-evaluates this module for every test file, and the
 * process must keep using the same root instead of leaking a new one per file.
 */

const ROOT_ENV = 'OHS_SANDBOX_ROOT';
const OWNER_FILE = '.sandbox-owner.json';
const ROOT_NAME = /^ohs-run-(\d+)$/;
const MANIFEST_PREFIX = 'ohs-run-manifest-';
const MANIFEST_NAME = /^ohs-run-manifest-(\d+)\.txt$/;

function pidIsAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    // EPERM means the process exists but belongs to another user: still alive.
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}

function removeTree(dir: string): void {
  // Windows keeps a vault's directory busy while a service process still holds it
  // as its cwd; retry briefly instead of leaving the tree behind (BMD-26).
  rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
}

/**
 * Delete `ohs-run-<pid>` roots left by processes that died without their exit
 * handler running (SIGKILL, hard timeout).
 *
 * Liveness gate, on purpose: a root is removed only after `process.kill(pid, 0)`
 * proves the pid no longer exists. A pid that is still alive belongs to a lane
 * that may be using this directory right now, so it is never touched — even if
 * the directory looks abandoned. A pid recycled by an unrelated process is
 * treated the same way (we delete nothing), so the worst case is a leaked
 * directory, never a concurrent lane losing the vault it is working in.
 */
function sweepDeadRoots(tmp: string, ownPid: number): void {
  let names: string[];
  try {
    names = readdirSync(tmp);
  } catch {
    return;
  }
  for (const name of names) {
    const manifest = MANIFEST_NAME.exec(name);
    if (manifest) {
      const owner = Number(manifest[1]);
      if (owner === ownPid || pidIsAlive(owner)) continue;
      try {
        unlinkSync(path.join(tmp, name));
      } catch {
        // Best effort.
      }
      continue;
    }
    const match = ROOT_NAME.exec(name);
    if (!match) continue;
    const pid = Number(match[1]);
    if (pid === ownPid) continue;
    if (pidIsAlive(pid)) continue;
    try {
      removeTree(path.join(tmp, name));
    } catch {
      // Best effort: another sweep or the owner's cleanup will get it later.
    }
  }
}

/**
 * Every worker records its root in a manifest named after its parent process
 * (the Vitest runner), so the runner's global teardown can find the roots of the
 * run it owns even when a worker is still alive at teardown time. Liveness alone
 * is not enough there: Vitest closes the pool after global teardown returns, so
 * an idle worker can outlive the sweep.
 */
function manifestPath(parentPid: number): string {
  return path.join(os.tmpdir(), `${MANIFEST_PREFIX}${parentPid}.txt`);
}

function registerRoot(root: string): void {
  try {
    appendFileSync(manifestPath(process.ppid), `${root}\n`);
  } catch {
    // Best effort: without the manifest the next run's dead-pid sweep still cleans up.
  }
}

function unregisterRoot(root: string): void {
  const file = manifestPath(process.ppid);
  try {
    const rest = readFileSync(file, 'utf8')
      .split('\n')
      .filter((line) => line !== '' && line !== root);
    if (rest.length > 0) writeFileSync(file, `${rest.join('\n')}\n`);
    else unlinkSync(file);
  } catch {
    // Already gone.
  }
}

/** The current process's sandbox root, created on first use and removed at exit. */
export function sandboxRoot(): string {
  const existing = process.env[ROOT_ENV];
  if (existing) {
    mkdirSync(existing, { recursive: true });
    return existing;
  }
  const tmp = os.tmpdir();
  sweepDeadRoots(tmp, process.pid);
  const root = path.join(tmp, `ohs-run-${process.pid}`);
  mkdirSync(root, { recursive: true });
  writeFileSync(
    path.join(root, OWNER_FILE),
    JSON.stringify({ pid: process.pid, startedAt: new Date().toISOString() }),
    'utf8',
  );
  process.env[ROOT_ENV] = root;
  registerRoot(root);
  // Exit handlers cannot await; the synchronous rmSync is enough for a normal
  // exit. Vitest stops workers with a hard kill on Windows (no 'exit', no
  // SIGTERM is delivered), so the runner's global teardown calls
  // sweepRunSandboxes() once the tests are over.
  const cleanup = (): void => {
    try {
      removeTree(root);
    } catch {
      // Never throw from an exit handler.
    }
    unregisterRoot(root);
  };
  process.once('exit', cleanup);
  process.once('SIGINT', () => {
    cleanup();
    process.exit(130);
  });
  process.once('SIGTERM', () => {
    cleanup();
    process.exit(143);
  });
  return root;
}

/**
 * Remove `ohs-run-<pid>` roots whose process is gone. Safe to call while other
 * lanes run: liveness is checked per pid, so a live lane's root is never touched.
 */
export function sweepOrphanSandboxes(): void {
  sweepDeadRoots(os.tmpdir(), process.pid);
}

/**
 * Remove every root this run registered in its manifest, plus roots of processes
 * that already died. Manifest roots belong to this run's own workers: at teardown
 * they may still hold directory handles, so whatever cannot be removed now stays
 * listed and is retried at process exit, once the pool has closed them. Unrelated
 * live lanes are never in this manifest and stay untouched.
 */
export function sweepRunSandboxes(): void {
  // The runner process is the parent of the run's workers, so their manifests
  // are named after its pid — which is also `process.pid` here.
  const file = manifestPath(process.pid);
  let roots: string[] = [];
  try {
    roots = readFileSync(file, 'utf8')
      .split('\n')
      .filter((line) => line !== '');
  } catch {
    // No manifest: nothing was created by this run.
  }
  const remaining = roots.filter((root) => {
    if (!ROOT_NAME.test(path.basename(root))) return false;
    try {
      removeTree(root);
    } catch {
      // Locked by a worker that is still alive; retried at exit.
    }
    return existsSync(root);
  });
  try {
    if (remaining.length === 0) unlinkSync(file);
    else writeFileSync(file, `${remaining.join('\n')}\n`);
  } catch {
    // Already gone.
  }
  sweepDeadRoots(os.tmpdir(), process.pid);
}

/**
 * The runner process exits after it has closed the worker pool, so the exit
 * handler is the first moment every root is guaranteed unlocked. Teardown alone
 * can run too early: Windows keeps a vault's directories busy while its worker
 * still holds them.
 */
export function installRunCleanup(): void {
  process.once('exit', () => {
    try {
      sweepRunSandboxes();
    } catch {
      // Never throw from an exit handler.
    }
  });
}

/** A unique directory inside this process's sandbox, named with `prefix`. */
export function sandboxDir(prefix: string): string {
  const dir = mkdtempSync(path.join(sandboxRoot(), prefix));
  // Callers that need a canonical path (e.g. git fixtures) get one here.
  return realpathSync.native(dir);
}

/** This process's private XDG cache root (auto-heal markers, local state). */
export function sandboxXdg(): string {
  const dir = path.join(sandboxRoot(), 'xdg');
  mkdirSync(dir, { recursive: true });
  return realpathSync.native(dir);
}
