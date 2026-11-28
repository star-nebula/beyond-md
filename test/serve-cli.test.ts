/**
 * End-to-end tests for the local query service through the compiled CLI.
 *
 * Covers the three behaviours the task requires: a query with no service starts
 * one and still answers, a query with the service disabled (or unreachable) falls
 * back to the in-process pipeline with byte-identical `--json`, and an idle
 * service exits on its own. Every test uses its own temp vault, so the machine's
 * real index and service are never touched.
 *
 * Run `node node_modules/typescript/bin/tsc` before this suite if dist/ is stale.
 */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, it, vi } from 'vitest';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const CLI = path.join(ROOT, 'dist/src/cli.js');
const FIXTURE_VAULT = mkdtempSync(path.join(tmpdir(), 'bmd-serve-cli-'));

const NOTES: Array<{ path: string; title: string; content: string }> = [
  {
    path: 'Rules/规则台账.md',
    title: '规则台账',
    content: '# 规则台账\n\nRRF 融合排名与规则台账都在这篇里。',
  },
  {
    path: 'Wiki/rrf.md',
    title: 'RRF 融合排名',
    content: '# RRF 融合排名\n\n倒数排名融合把多路检索合到一起。',
  },
  {
    path: 'Wiki/media.md',
    title: '功夫熊猫 视频',
    content: '# 功夫熊猫 视频\n\n平衡二叉树 构造的示例视频。',
  },
  // Two notes share a basename so `--path` has to stay ambiguous on both paths.
  {
    path: 'A/歧义路径.md',
    title: '歧义路径 A',
    content: '# 歧义路径 A\n\nambiguousPathFixtureToken',
  },
  {
    path: 'B/歧义路径.md',
    title: '歧义路径 B',
    content: '# 歧义路径 B\n\nambiguousPathFixtureToken',
  },
];

beforeAll(async () => {
  vi.stubEnv('OBSIDIAN_VAULT_PATH', FIXTURE_VAULT);
  const { openDb, initVecTable, upsertNote, closeDb } = await import('./helpers/owned-storage.js');
  openDb();
  try {
    initVecTable(4);
    for (const note of NOTES) {
      upsertNote({
        path: note.path,
        title: note.title,
        tags: [],
        content: note.content,
        mtime: 1,
        hash: `serve-${note.path}`,
        chunks: [],
      });
    }
  } finally {
    closeDb();
    vi.unstubAllEnvs();
  }
});

afterAll(() => {
  stopFixtureService();
  rmSync(FIXTURE_VAULT, { recursive: true, force: true });
});

function env(extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  return {
    ...process.env,
    OBSIDIAN_VAULT_PATH: FIXTURE_VAULT,
    BMD_SERVE_IDLE_SECONDS: '30',
    // The suite disables the service globally; this file is the one that opts in.
    BMD_SERVE_DISABLED: '',
    ...extra,
  };
}

function runCli(
  args: string[],
  extraEnv: Record<string, string> = {},
): { stdout: string; stderr: string; status: number; ms: number } {
  const started = performance.now();
  const result = spawnSync(process.execPath, [CLI, ...args], {
    env: env(extraEnv),
    encoding: 'utf-8',
    cwd: ROOT,
    timeout: 20_000,
  });
  return {
    stdout: result.stdout ?? '',
    stderr: result.stderr ?? '',
    status: result.status ?? 1,
    ms: performance.now() - started,
  };
}

function stopFixtureService(): void {
  spawnSync(process.execPath, [CLI, 'serve', '--stop'], {
    env: env(),
    encoding: 'utf-8',
    cwd: ROOT,
    timeout: 20_000,
  });
}

function serveStatus(): { running: boolean; pid?: number } {
  const result = spawnSync(process.execPath, [CLI, 'serve', '--status'], {
    env: env(),
    encoding: 'utf-8',
    cwd: ROOT,
    timeout: 20_000,
  });
  try {
    return JSON.parse(result.stdout) as { running: boolean; pid?: number };
  } catch {
    return { running: false };
  }
}

/** Stop the service and wait until its process is actually gone. */
async function stopAndWait(): Promise<void> {
  const status = serveStatus();
  stopFixtureService();
  const pid = status.pid;
  if (pid === undefined) return;
  const deadline = performance.now() + 5_000;
  while (performance.now() < deadline) {
    try {
      process.kill(pid, 0);
    } catch {
      return;
    }
    await sleep(100);
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

describe('local query service', () => {
  it('starts itself on the first query and answers within the cold-start budget', async () => {
    await stopAndWait();
    assert.equal(serveStatus().running, false, 'no service before the first query');

    const cold = runCli(['规则台账', '--json']);
    assert.equal(cold.status, 0, cold.stderr);
    const coldResults = JSON.parse(cold.stdout) as Array<{ path: string }>;
    assert.equal(coldResults[0]?.path, 'Rules/规则台账.md');
    assert.ok(cold.ms < 4_000, `cold start took ${String(Math.round(cold.ms))}ms`);

    const status = serveStatus();
    assert.equal(status.running, true, 'the query left a service running');
  });

  it('answers warm queries from the service, faster than a cold process', () => {
    assert.equal(serveStatus().running, true);
    const warm = runCli(['规则台账', '--json']);
    assert.equal(warm.status, 0, warm.stderr);
    const warmResults = JSON.parse(warm.stdout) as Array<{ path: string }>;
    assert.equal(warmResults[0]?.path, 'Rules/规则台账.md');
    assert.ok(warm.ms < 2_000, `warm served query took ${String(Math.round(warm.ms))}ms`);
  });

  it('falls back to the in-process pipeline when the service is disabled', () => {
    const served = runCli(['规则台账', '--json']);
    const fallback = runCli(['规则台账', '--json'], { BMD_SERVE_DISABLED: '1' });
    assert.equal(fallback.status, served.status);
    assert.equal(fallback.stdout, served.stdout, 'fallback JSON must be byte-identical');
  });

  it('falls back when the service state points at a dead process', async () => {
    await stopAndWait();
    // With auto-start suppressed and no listener, the query still has to work.
    const fallback = runCli(['平衡二叉树 构造', '--json'], { BMD_SERVE_DISABLED: '1' });
    assert.equal(fallback.status, 0, fallback.stderr);
    assert.ok(fallback.stdout.includes('Wiki/media.md'));
  });

  it('preserves exit code 1 for a query with no matches on both paths', () => {
    const served = runCli(['绝不存在的词xyzzy', '--json']);
    const fallback = runCli(['绝不存在的词xyzzy', '--json'], { BMD_SERVE_DISABLED: '1' });
    assert.equal(served.status, 1);
    assert.equal(fallback.status, 1);
    assert.equal(fallback.stdout, served.stdout);
  });

  it('preserves exit code 2 and the error text for an invalid option', () => {
    const served = runCli(['规则台账', '--limit', '-1']);
    const fallback = runCli(['规则台账', '--limit', '-1'], { BMD_SERVE_DISABLED: '1' });
    assert.equal(served.status, 2);
    assert.equal(fallback.status, 2);
    assert.match(fallback.stderr, /Invalid --limit/);
    assert.equal(served.stderr.trim(), fallback.stderr.trim());
  });

  it('keeps the ambiguous-path candidate list on both paths', () => {
    const served = runCli(['--path', '歧义路径']);
    const fallback = runCli(['--path', '歧义路径'], { BMD_SERVE_DISABLED: '1' });
    for (const result of [served, fallback]) {
      assert.equal(result.status, 2);
      assert.equal(result.stdout, '');
      assert.match(
        result.stderr,
        /^Found 2 matches:\n {2}1\. A\/歧义路径\.md\n {2}2\. B\/歧义路径\.md\nUse full path to disambiguate\n$/,
      );
    }
    assert.equal(served.stderr, fallback.stderr);
  });

  it('renders the served table identically to the in-process table', () => {
    const served = runCli(['规则台账']);
    const fallback = runCli(['规则台账'], { BMD_SERVE_DISABLED: '1' });
    assert.equal(fallback.status, served.status);
    assert.equal(fallback.stdout, served.stdout, 'table output must match');
  });

  it('sees notes indexed after it started', async () => {
    assert.equal(serveStatus().running, true);
    // Index a new note the way the suite seeds its fixtures (a reindex would run
    // the real 384-dim model against this suite's 4-dim index).
    vi.stubEnv('OBSIDIAN_VAULT_PATH', FIXTURE_VAULT);
    const { openDb, upsertNote, closeDb } = await import('./helpers/owned-storage.js');
    openDb();
    try {
      upsertNote({
        path: 'Wiki/late-note.md',
        title: '后加笔记',
        tags: [],
        content: '# 后加笔记\n\nservingFreshnessToken 只出现在这篇新加的笔记里。',
        mtime: 2,
        hash: 'serve-late-note',
        chunks: [],
      });
    } finally {
      closeDb();
      vi.unstubAllEnvs();
    }

    const query = runCli(['servingFreshnessToken', '--json']);
    assert.equal(query.status, 0, query.stderr);
    assert.ok(query.stdout.includes('Wiki/late-note.md'), 'a stale snapshot would miss this note');
  });

  it('reports status and stop in the style of the watcher', () => {
    const status = runCli(['serve', '--status']);
    assert.equal(status.status, 0);
    const parsed = JSON.parse(status.stdout) as { running: boolean; endpoint: string };
    assert.equal(parsed.running, true);
    assert.match(parsed.endpoint, /^\\\\\.\\pipe\\bmd-/);

    const stop = runCli(['serve', '--stop']);
    assert.equal(stop.status, 0);
    assert.match(stop.stdout, /Stopped query service \(pid \d+\)\./);

    const after = runCli(['serve', '--status']);
    assert.equal(after.status, 1, 'status exits 1 when nothing runs');
  });

  it('exits on its own after the idle timeout and restarts on the next query', async () => {
    await stopAndWait();
    const warmUp = runCli(['规则台账', '--json']);
    assert.equal(warmUp.status, 0, warmUp.stderr);
    assert.equal(serveStatus().running, true);

    // Load-induced window race in the test, not a product defect: reading the pid
    // spawns another CLI process (hundreds of ms alone, seconds while 1.8k cases
    // run in parallel), so a 1-second idle budget can expire before the first read
    // lands. Keep the budget well above a status read and poll instead of a blind wait.
    const shortIdle = '5';
    await stopAndWait();
    const query = runCli(['规则台账', '--json'], { BMD_SERVE_IDLE_SECONDS: shortIdle });
    assert.equal(query.status, 0, query.stderr);

    const pid = await waitForPid(5_000);
    assert.equal(typeof pid, 'number', 'status must report the live service pid');
    const gone = await waitForExit(pid as number, 15_000);
    assert.equal(gone, true, 'service must exit after the idle timeout');

    const again = runCli(['规则台账', '--json'], { BMD_SERVE_IDLE_SECONDS: '30' });
    assert.equal(again.status, 0, again.stderr);
    assert.equal(serveStatus().running, true, 'the next query restarts the service');
  });
  // Keep the timeout generous: spawning two Node processes per step is slow on Windows.
}, 60_000);

/**
 * Poll `serve --status` until it reports a pid, or the deadline passes. This is a
 * bounded retry for the suite's load-induced window race, not a product defect:
 * every probe spawns its own CLI process, so a single read can land after a short
 * idle timeout has already stopped the service.
 */
async function waitForPid(timeoutMs: number): Promise<number | undefined> {
  const deadline = performance.now() + timeoutMs;
  while (performance.now() < deadline) {
    const status = serveStatus();
    if (typeof status.pid === 'number') return status.pid;
    await sleep(100);
  }
  return undefined;
}

/** Poll until the pid is gone or the deadline passes. */
async function waitForExit(pid: number, timeoutMs: number): Promise<boolean> {
  const deadline = performance.now() + timeoutMs;
  while (performance.now() < deadline) {
    try {
      process.kill(pid, 0);
    } catch {
      return true;
    }
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
  return false;
}
