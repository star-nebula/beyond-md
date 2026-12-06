/**
 * Unit and in-process coverage for the BMD-45 coverage gap: the search-path
 * watcher auto-start's fresh-vault branches and the first-index wait.
 *
 * Unlike watcher-autostart.test.ts (whose fixture vault already has a
 * database, so firstRun is always false there), these cases exercise the
 * fresh-vault path: `vaultHasIndexableSources` as the spawn gate,
 * `waitForFirstIndex` with its five-second window and its stderr notice, and
 * `countIndexedNotes`'s closed-connection fallback. The search-cli cases drive
 * `createSearchProgram` in-process (not through dist/) so the source module's
 * private helpers actually count toward coverage.
 */
import { existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import { sandboxDir } from './helpers/sandbox.js';

const createdPaths: string[] = [];

function makeVault(prefix: string): string {
  const vault = sandboxDir(`bmd45-${prefix}-`);
  createdPaths.push(vault);
  return vault;
}

function setVault(vaultPath: string): void {
  process.env.OBSIDIAN_VAULT_PATH = vaultPath;
}

/** Close any in-process database handle before touching the vault's files. */
async function closeOpenDatabase(): Promise<void> {
  const db = await import('../src/storage/db.js');
  db.closeDb();
}

async function cleanupWatcherArtifacts(vaultPath: string): Promise<void> {
  await closeOpenDatabase();
  for (const suffix of ['-watch.json', '-watch-spawn.json', '', '-wal', '-shm']) {
    rmSync(join(vaultPath, '.bmd.db') + suffix, { force: true, maxRetries: 5, retryDelay: 100 });
  }
}

/**
 * Re-import watcher-state (and its config) against the current
 * OBSIDIAN_VAULT_PATH. resetModules is required because config derives dbPath
 * from the environment at import time.
 */
async function loadWatcherState() {
  vi.resetModules();
  const { config } = await import('../src/runtime/config.js');
  const watcher = await import('../src/runtime/watcher-state.js');
  return { config, watcher };
}

function spawnMarkerTimestamp(vaultPath: string): number | null {
  try {
    const parsed = JSON.parse(
      readFileSync(join(vaultPath, '.bmd.db-watch-spawn.json'), 'utf8'),
    ) as { lastAttemptMs?: number };
    return typeof parsed.lastAttemptMs === 'number' ? parsed.lastAttemptMs : null;
  } catch {
    return null;
  }
}

/**
 * Point process.argv[1] at a harmless exit-0 script so startDetachedWatcher
 * spawns a real (but instantly finished) detached child instead of the vitest
 * worker entry.
 */
function stubCliEntry(entryPath: string): () => void {
  const originalArgv = process.argv;
  process.argv = [originalArgv[0] ?? 'node', entryPath];
  return () => {
    process.argv = originalArgv;
  };
}

function makeFakeEntry(): string {
  const entryPath = join(sandboxDir('bmd45-entry-'), 'fake-entry.js');
  createdPaths.push(entryPath);
  writeFileSync(entryPath, 'process.exit(0);\n', 'utf8');
  return entryPath;
}

/**
 * Run one search through the real search command in-process. stdout/stderr are
 * captured so the retry notice can be asserted verbatim; fulltext mode keeps
 * the embedding model out of the pipeline.
 */
async function driveSearch(
  query: string,
): Promise<{ stdout: string; stderr: string; exitCode: number }> {
  vi.resetModules();
  const { createSearchProgram } = await import('../src/transports/search-cli.js');
  const stdoutChunks: string[] = [];
  const stderrChunks: string[] = [];
  const stdoutSpy = vi.spyOn(process.stdout, 'write').mockImplementation((chunk: unknown) => {
    stdoutChunks.push(String(chunk));
    return true;
  });
  const stderrSpy = vi.spyOn(process.stderr, 'write').mockImplementation((chunk: unknown) => {
    stderrChunks.push(String(chunk));
    return true;
  });
  const previousExitCode = process.exitCode;
  let actionExitCode: number;
  try {
    const program = createSearchProgram();
    await program.parseAsync(['search', query, '--mode', 'fulltext', '--json'], {
      from: 'user',
    });
    actionExitCode = typeof process.exitCode === 'number' ? process.exitCode : 0;
  } finally {
    stdoutSpy.mockRestore();
    stderrSpy.mockRestore();
    process.exitCode = previousExitCode;
  }
  return {
    stdout: stdoutChunks.join(''),
    stderr: stderrChunks.join(''),
    exitCode: actionExitCode,
  };
}

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe('ensureWatcherRunningForSearch (unit)', () => {
  it('returns WATCHER_NOT_STARTED without consulting shouldSpawn when BMD_WATCH_DISABLED=1', async () => {
    const vault = makeVault('disabled');
    setVault(vault);
    process.env.BMD_WATCH_DISABLED = '1';
    try {
      const { watcher } = await loadWatcherState();
      let calls = 0;
      const outcome = await watcher.ensureWatcherRunningForSearch(() => {
        calls += 1;
        return true;
      });
      expect(outcome).toEqual({ started: false, firstRun: false });
      expect(calls).toBe(0);
      expect(existsSync(join(vault, '.bmd.db-watch-spawn.json'))).toBe(false);
    } finally {
      delete process.env.BMD_WATCH_DISABLED;
      await cleanupWatcherArtifacts(vault);
    }
  });

  it('does not spawn for a fresh vault whose shouldSpawn callback reports nothing indexable', async () => {
    const vault = makeVault('fresh-empty');
    setVault(vault);
    process.env.BMD_WATCH_DISABLED = '';
    try {
      const { watcher } = await loadWatcherState();
      let calls = 0;
      const outcome = await watcher.ensureWatcherRunningForSearch(() => {
        calls += 1;
        return false;
      });
      // The shouldSpawn=false branch returns the shared WATCHER_NOT_STARTED
      // constant: firstRun is not echoed back on this path.
      expect(outcome).toEqual({ started: false, firstRun: false });
      expect(calls).toBe(1);
      expect(spawnMarkerTimestamp(vault)).toBeNull();
    } finally {
      await cleanupWatcherArtifacts(vault);
    }
  });

  it('spawns a detached watcher for a fresh vault with indexable sources', async () => {
    const vault = makeVault('fresh-spawn');
    setVault(vault);
    process.env.BMD_WATCH_DISABLED = '';
    const restore = stubCliEntry(makeFakeEntry());
    try {
      const { watcher } = await loadWatcherState();
      const outcome = await watcher.ensureWatcherRunningForSearch(() => true);
      expect(outcome.started).toBe(true);
      expect(outcome.firstRun).toBe(true);
      expect(spawnMarkerTimestamp(vault)).not.toBeNull();
    } finally {
      restore();
      await cleanupWatcherArtifacts(vault);
    }
  });

  it('reports firstRun:false for an existing database and never consults shouldSpawn', async () => {
    const vault = makeVault('existing-db');
    setVault(vault);
    process.env.BMD_WATCH_DISABLED = '';
    writeFileSync(join(vault, '.bmd.db'), 'placeholder', 'utf8');
    const restore = stubCliEntry(makeFakeEntry());
    try {
      const { watcher } = await loadWatcherState();
      let calls = 0;
      const outcome = await watcher.ensureWatcherRunningForSearch(() => {
        calls += 1;
        return true;
      });
      expect(outcome).toEqual({ started: true, firstRun: false });
      expect(calls).toBe(0);
    } finally {
      restore();
      await cleanupWatcherArtifacts(vault);
    }
  });

  it('skips spawning while the spawn-attempt marker is still fresh', async () => {
    const vault = makeVault('throttle');
    setVault(vault);
    process.env.BMD_WATCH_DISABLED = '';
    try {
      const { watcher } = await loadWatcherState();
      const planted = Date.now();
      writeFileSync(
        join(vault, '.bmd.db-watch-spawn.json'),
        JSON.stringify({ lastAttemptMs: planted }),
        'utf8',
      );
      const outcome = await watcher.ensureWatcherRunningForSearch(() => true);
      expect(outcome).toEqual({ started: false, firstRun: true });
      // The throttled attempt must not refresh the marker.
      expect(spawnMarkerTimestamp(vault)).toBe(planted);
    } finally {
      await cleanupWatcherArtifacts(vault);
    }
  });
});

describe('search-cli fresh-vault path (in-process through createSearchProgram)', () => {
  it('a query on a fresh vault with indexable sources spawns, waits for the first index, then answers with the retry notice', async () => {
    const vault = makeVault('fresh-wait');
    mkdirSync(join(vault, 'Rules'), { recursive: true });
    writeFileSync(
      join(vault, 'Rules', '规则台账.md'),
      '# 规则台账\n\nbmd45FreshVaultToken 只出现在这篇笔记里。\n',
      'utf8',
    );
    setVault(vault);
    process.env.BMD_WATCH_DISABLED = '';
    const restore = stubCliEntry(makeFakeEntry());
    try {
      const outcome = await driveSearch('bmd45FreshVaultToken');
      // The wait window (5s) expired without a completed first index: the
      // original empty result stands and stderr carries the retry notice.
      expect(JSON.parse(outcome.stdout)).toEqual([]);
      expect(outcome.stderr).toContain('索引正在建立，请稍后重试');
      // The spawn really happened (started + firstRun): the marker is on disk.
      expect(spawnMarkerTimestamp(vault)).not.toBeNull();
    } finally {
      restore();
      await cleanupWatcherArtifacts(vault);
    }
  }, 20_000);

  it('a query on a fresh vault without indexable sources never spawns and never waits', async () => {
    const vault = makeVault('fresh-no-sources');
    setVault(vault);
    process.env.BMD_WATCH_DISABLED = '';
    try {
      const outcome = await driveSearch('anything');
      expect(JSON.parse(outcome.stdout)).toEqual([]);
      expect(outcome.stderr).not.toContain('索引正在建立，请稍后重试');
      expect(spawnMarkerTimestamp(vault)).toBeNull();
      expect(existsSync(join(vault, '.bmd.db-watch.json'))).toBe(false);
    } finally {
      await cleanupWatcherArtifacts(vault);
    }
  });
});

describe('countIndexedNotes (unit)', () => {
  it('counts rows from an initialized database', async () => {
    const vault = makeVault('report-count');
    setVault(vault);
    vi.resetModules();
    const { openDb, initVecTable, closeDb, upsertNote } =
      await import('./helpers/owned-storage.js');
    const { countIndexedNotes } = await import('../src/storage/index-report.js');
    openDb();
    try {
      expect(countIndexedNotes()).toBe(0);
      initVecTable(4);
      for (const hash of ['hash-a', 'hash-b']) {
        upsertNote({
          path: `${hash}.md`,
          title: hash,
          tags: [],
          content: 'alpha beta',
          mtime: 1,
          hash,
          chunks: [],
        });
      }
      expect(countIndexedNotes()).toBe(2);
    } finally {
      closeDb();
      await cleanupWatcherArtifacts(vault);
    }
  });

  it('returns 0 instead of throwing when the database connection is not open', async () => {
    const vault = makeVault('report-count-closed');
    setVault(vault);
    vi.resetModules();
    const { countIndexedNotes } = await import('../src/storage/index-report.js');
    // After resetModules the db singleton is fresh and closed: getDb() would
    // throw, and countIndexedNotes must swallow that and answer 0.
    expect(countIndexedNotes()).toBe(0);
    await cleanupWatcherArtifacts(vault);
  });
});

afterAll(() => {
  for (const target of createdPaths) {
    const stats = statSync(target, { throwIfNoEntry: false });
    rmSync(target, {
      recursive: stats?.isDirectory() ?? false,
      force: true,
      maxRetries: 5,
      retryDelay: 100,
    });
  }
  delete process.env.OBSIDIAN_VAULT_PATH;
});
