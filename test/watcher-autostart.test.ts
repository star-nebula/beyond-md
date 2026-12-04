/**
 * End-to-end tests for the search-path watcher auto-start (BMD-43).
 *
 * A query on an index nobody is keeping fresh now spawns a detached `bmd watch`
 * as a side effect (mirroring the query service's auto-start). The cases here
 * are the acceptance criteria the task sheet asks a test to cover:
 *
 *   1. a search with no watcher leaves one running (auto-start),
 *   2. consecutive queries never spawn a second watcher (liveness short-circuit
 *      plus the spawn-attempt throttle),
 *   3. `BMD_WATCH_DISABLED=1` suppresses the spawn entirely,
 *   4. an empty vault (no `.bmd.db` yet) never spawns.
 *
 * The fixture is a real vault: a Markdown file on disk indexed once through the
 * compiled CLI (`reindex`, local embedding model). Real files matter — a
 * watcher's first scan removes index rows whose note no longer exists on disk
 * (src/indexing/indexer.ts cleanupStaleNotes), so DB-only fixtures would be
 * wiped by the very watcher this suite spawns. The machine's real index and
 * watcher are never touched: every case points OBSIDIAN_VAULT_PATH at its own
 * temp vault.
 *
 * Run `npm run build` before this suite if dist/ is stale.
 */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, it } from 'vitest';
import { sandboxDir } from './helpers/sandbox.js';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const CLI = path.join(ROOT, 'dist/src/cli.js');

// Two fixture vaults: one with a real indexed note (auto-start cases) and one
// without any database (the empty-vault case).
const FIXTURE_VAULT = sandboxDir('bmd-watch-start-');
const EMPTY_VAULT = sandboxDir('bmd-watch-empty-');

function env(extra: Record<string, string> = {}, targetVault = FIXTURE_VAULT): NodeJS.ProcessEnv {
  return {
    ...process.env,
    OBSIDIAN_VAULT_PATH: targetVault,
    // The suite disables both daemons globally (test/setup-vault-environment.ts);
    // these cases opt the watcher back in. The query service stays off so every
    // search runs in-process and the spawn decision stays observable.
    BMD_SERVE_DISABLED: '1',
    BMD_WATCH_DISABLED: '',
    // One second: the throttle window the "no storm" case relies on. The product
    // default (60s) would make the suite wait a minute to observe a respawn.
    BMD_WATCH_RETRY_SECONDS: '1',
    ...extra,
  };
}

function runCli(
  args: string[],
  extraEnv: Record<string, string> = {},
  targetVault = FIXTURE_VAULT,
): { stdout: string; stderr: string; status: number } {
  const result = spawnSync(process.execPath, [CLI, ...args], {
    env: env(extraEnv, targetVault),
    encoding: 'utf-8',
    cwd: ROOT,
    timeout: 20_000,
  });
  return {
    stdout: result.stdout ?? '',
    stderr: result.stderr ?? '',
    status: result.status ?? 1,
  };
}

function stopFixtureWatcher(): void {
  runCli(['watch', '--stop']);
}

function watcherStatus(targetVault = FIXTURE_VAULT): { running: boolean; pid?: number } {
  const result = runCli(['watch', '--status'], {}, targetVault);
  try {
    return JSON.parse(result.stdout) as { running: boolean; pid?: number };
  } catch {
    return { running: false };
  }
}

/** The spawn-attempt marker is what the throttle consults; tests reset it. */
function clearSpawnMarker(vault = FIXTURE_VAULT): void {
  rmSync(`${vault}/.bmd.db-watch-spawn.json`, { force: true });
}

function spawnMarkerAge(vault = FIXTURE_VAULT): number {
  try {
    const parsed = JSON.parse(readFileSync(`${vault}/.bmd.db-watch-spawn.json`, 'utf8')) as {
      lastAttemptMs?: number;
    };
    return typeof parsed.lastAttemptMs === 'number' ? Date.now() - parsed.lastAttemptMs : Infinity;
  } catch {
    return Infinity;
  }
}

/** Poll `watch --status` until the detached child has registered itself. */
async function waitForRunning(timeoutMs: number): Promise<void> {
  const deadline = performance.now() + timeoutMs;
  while (performance.now() < deadline) {
    if (watcherStatus().running) return;
    await sleep(100);
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** The raw throttle timestamp the marker carries, or null when absent. */
function spawnMarkerTimestamp(vault = FIXTURE_VAULT): number | null {
  try {
    const parsed = JSON.parse(readFileSync(`${vault}/.bmd.db-watch-spawn.json`, 'utf8')) as {
      lastAttemptMs?: number;
    };
    return typeof parsed.lastAttemptMs === 'number' ? parsed.lastAttemptMs : null;
  } catch {
    return null;
  }
}

beforeAll(() => {
  mkdirSync(`${FIXTURE_VAULT}/Rules`, { recursive: true });
  mkdirSync(EMPTY_VAULT, { recursive: true });
  // A real note on disk: the watcher's first scan must see the file behind the
  // index row, or it would delete the row (correct cleanup, wrong for this test).
  writeFileSync(
    `${FIXTURE_VAULT}/Rules/规则台账.md`,
    '# 规则台账\n\nwatcherAutostartToken 只出现在这篇笔记里。\n',
    'utf8',
  );
  // Index it once through the compiled CLI with the local embedding model, so
  // the searches below run against a complete index (body tokens included).
  const indexed = runCli(['reindex']);
  assert.equal(indexed.status, 0, `reindex fixture failed: ${indexed.stderr}`);
});

afterAll(() => {
  // The suite opts back in to auto-start, so a watcher may be alive on the
  // fixture vault; stop it before the vault tree disappears underneath it.
  stopFixtureWatcher();
  rmSync(FIXTURE_VAULT, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  rmSync(EMPTY_VAULT, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

describe('search-path watcher auto-start', () => {
  it('starts the watcher on the first query when none is running', async () => {
    stopFixtureWatcher();
    clearSpawnMarker();
    assert.equal(watcherStatus().running, false, 'no watcher before the first query');

    const query = runCli(['watcherAutostartToken', '--json']);
    assert.equal(query.status, 0, `${query.stderr}\nstdout: ${query.stdout.slice(0, 400)}`);
    const results = JSON.parse(query.stdout) as Array<{ path: string }>;
    assert.equal(results[0]?.path, 'Rules/规则台账.md', 'the query itself still answers');

    // The child registers asynchronously; poll instead of assuming a fixed delay.
    await waitForRunning(10_000);
    const status = watcherStatus();
    assert.equal(status.running, true, 'the query left a watcher running');
    assert.equal(typeof status.pid, 'number', 'the watcher reported its pid');

    const stateFile = `${FIXTURE_VAULT}/.bmd.db-watch.json`;
    assert.ok(existsSync(stateFile), 'the watcher registered its state file');
    const registered = JSON.parse(readFileSync(stateFile, 'utf8')) as { pid: number };
    assert.equal(registered.pid, status.pid, 'the state file names the running watcher');
    assert.notEqual(
      spawnMarkerAge(),
      Infinity,
      'the auto-start recorded its spawn attempt (throttle bookkeeping)',
    );
  });

  it('does not spawn a second watcher on consecutive queries', () => {
    assert.equal(
      watcherStatus().running,
      true,
      'precondition: the first case left a watcher running',
    );
    const before = watcherStatus().pid;
    const markerBefore = spawnMarkerTimestamp();

    for (let i = 0; i < 3; i++) {
      const query = runCli(['watcherAutostartToken', '--json']);
      assert.equal(query.status, 0, query.stderr);
    }

    assert.equal(watcherStatus().pid, before, 'the same watcher survived three queries');
    assert.equal(
      spawnMarkerTimestamp(),
      markerBefore,
      'no spawn attempt was even recorded while the watcher is live',
    );
  });

  it('does not respawn inside the throttle window after the watcher dies', async () => {
    stopFixtureWatcher();
    assert.equal(watcherStatus().running, false, 'watcher stopped for the throttle case');

    // Plant a marker stamped just now: exactly what a spawn attempt moments
    // ago would have left behind. (Relying on an earlier case's real marker
    // would be flaky — by the time this case runs, its 1-second window is
    // long gone under a suite's slower steps.)
    const planted = Date.now();
    writeFileSync(
      `${FIXTURE_VAULT}/.bmd.db-watch-spawn.json`,
      JSON.stringify({ lastAttemptMs: planted }),
    );

    const query = runCli(['watcherAutostartToken', '--json']);
    assert.equal(query.status, 0, query.stderr);
    assert.equal(watcherStatus().running, false, 'no respawn inside the retry window');
    assert.equal(
      spawnMarkerTimestamp(),
      planted,
      'the throttled attempt did not refresh the marker',
    );

    // After the window the next query is allowed to try again.
    await sleep(1_100);
    clearSpawnMarker();
    const retry = runCli(['watcherAutostartToken', '--json']);
    assert.equal(retry.status, 0, retry.stderr);
    await waitForRunning(10_000);
    assert.equal(watcherStatus().running, true, 'after the window the watcher starts again');
  });

  it('never spawns when BMD_WATCH_DISABLED=1', () => {
    stopFixtureWatcher();
    clearSpawnMarker();

    const query = runCli(['watcherAutostartToken', '--json'], { BMD_WATCH_DISABLED: '1' });
    assert.equal(query.status, 0, query.stderr);
    const results = JSON.parse(query.stdout) as Array<{ path: string }>;
    assert.equal(results[0]?.path, 'Rules/规则台账.md', 'the query still answers in-process');
    assert.equal(watcherStatus().running, false, 'no watcher was started');
    assert.equal(existsSync(`${FIXTURE_VAULT}/.bmd.db-watch.json`), false, 'no state file');
    assert.equal(
      existsSync(`${FIXTURE_VAULT}/.bmd.db-watch-spawn.json`),
      false,
      'not even a spawn attempt was recorded',
    );
  });

  it('never spawns for an empty vault with no index database', () => {
    assert.equal(
      existsSync(`${EMPTY_VAULT}/.bmd.db`),
      false,
      'precondition: the empty vault has no database yet',
    );

    const query = runCli(['watcherAutostartToken', '--json'], {}, EMPTY_VAULT);
    // An empty vault has nothing to find: the query answers with no results and
    // exits 1 (the same contract as any no-match search).
    assert.equal(query.status, 1, query.stderr);
    assert.deepEqual(JSON.parse(query.stdout), [], 'no results in an empty vault');

    // The in-process query creates the database as a side effect; the watcher
    // decision was made before that, so nothing must have been spawned and no
    // attempt marker may exist next to the freshly created database.
    assert.equal(existsSync(`${EMPTY_VAULT}/.bmd.db-watch.json`), false, 'no watcher state');
    assert.equal(
      existsSync(`${EMPTY_VAULT}/.bmd.db-watch-spawn.json`),
      false,
      'no spawn attempt marker',
    );
    assert.equal(watcherStatus(EMPTY_VAULT).running, false, 'no watcher on the empty vault');
  });
});
