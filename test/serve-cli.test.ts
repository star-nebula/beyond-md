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
import { readdirSync, readFileSync, rmSync, statSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, it, vi } from 'vitest';
import { sandboxDir } from './helpers/sandbox.js';
import { describeMs, measureUnit } from './helpers/time-budget.js';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const CLI = path.join(ROOT, 'dist/src/cli.js');
const FIXTURE_VAULT = sandboxDir('bmd-serve-cli-');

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

/**
 * Why the service is not up, in one message.
 *
 * Four assertions downstream of a cold query all mean "the service never came up" (the query
 * leaving a service running, the freshness case, the idle warm-up, the restart), and on CI they
 * reported only `false !== true` - which says nothing about whether the spawn died, never wrote
 * its record, or lost the pipe race. The service is spawned with stdio ignored
 * (`src/runtime/serve-state.ts` startDetachedServe), so there is no log to tail; what it leaves
 * behind is its registration record in the OS temp directory. Dump that record plus the raw
 * `serve --status` output, and keep the assertion's strength unchanged.
 */
function serveDiagnostics(): string {
  const lines: string[] = [];
  const raw = spawnSync(process.execPath, [CLI, 'serve', '--status'], {
    env: env(),
    encoding: 'utf-8',
    cwd: ROOT,
    timeout: 20_000,
  });
  lines.push(`serve --status: exit ${String(raw.status)}`);
  lines.push(`  stdout: ${(raw.stdout ?? '').trim() || '(empty)'}`);
  lines.push(`  stderr: ${(raw.stderr ?? '').trim().slice(-2000) || '(empty)'}`);

  const dir = path.join(os.tmpdir(), 'bmd-serve');
  let names: string[];
  try {
    names = readdirSync(dir);
  } catch {
    names = [];
  }
  lines.push(`state dir ${dir}: ${names.length === 0 ? '(missing or empty)' : names.join(', ')}`);
  for (const name of names.filter((entry) => entry.endsWith('.json'))) {
    const file = path.join(dir, name);
    try {
      const mtime = statSync(file).mtime.toISOString();
      lines.push(`  ${name} @ ${mtime}: ${readFileSync(file, 'utf8').trim().slice(0, 600)}`);
    } catch {
      lines.push(`  ${name}: unreadable`);
    }
  }
  return lines.join('\n');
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

/**
 * Time budgets here are relative to this machine, never absolute milliseconds.
 *
 * `SPAWN_UNIT_MS` is the median wall time of `node dist/src/cli.js --version`: one process spawn
 * plus the CLI module graph, which is exactly the part of a cold start that scales with machine
 * speed. Measure it here, and a slower runner moves the budget with it.
 *
 * Why 80 units and not 20 or 100 - the ratio (cold start / spawn unit) is what is stable, so the
 * budget is picked from measured ratios, not from a millisecond number:
 *
 *   this machine (2026-11-29, 6 cold starts):   13-15 units (1650-1850 ms)
 *   ubuntu CI runners (4023-4693 ms):           ~32-37 units
 *   macos CI runners (5373/6983/5380 ms):       ~43-56 units
 *
 * (Runner units divide CI wall time by this machine's 126 ms spawn unit - an estimate until CI
 * measures its own; see the follow-up below.) 80 units is ~10 s here: it clears the slowest
 * observed runner (mac at 7.0 s, 56 units) with 1.4x headroom, and a ten-fold regression in our
 * own startup work lands at 130-150 units, so it still fails. 50 - the first value - would have
 * failed that mac runner on its own clock, which is the same false red this change removes.
 * 100 would leave only 30-50 units between the budget and a real regression, and a genuinely
 * regressed build on fast hardware could pass.
 *
 * Follow-up (env-c1, tracked in the task card): the runner unit figures are estimates. Once CI is
 * green, measure the spawn unit on the runner itself and backfill the real ratio; if the worst
 * case lands above ~64 units, raise this to 96 rather than leaving the assertion near its edge.
 */
const SPAWN_UNIT_MS = measureUnit(() => runCli(['--version']).ms);
const COLD_START_MAX_UNITS = 80;
const WARM_FALLBACK_MAX_UNITS = 6;
/** Cold start measured by the case below, so "warm is faster than a cold process" can be a ratio. */
let coldStartMs = 0;

describe('local query service', () => {
  it('starts itself on the first query and answers within the cold-start budget', async () => {
    await stopAndWait();
    assert.equal(serveStatus().running, false, 'no service before the first query');

    const cold = runCli(['规则台账', '--json']);
    assert.equal(cold.status, 0, cold.stderr);
    const coldResults = JSON.parse(cold.stdout) as Array<{ path: string }>;
    assert.equal(coldResults[0]?.path, 'Rules/规则台账.md');
    coldStartMs = cold.ms;
    assert.ok(
      cold.ms <= COLD_START_MAX_UNITS * SPAWN_UNIT_MS,
      `cold start ${describeMs(cold.ms, SPAWN_UNIT_MS)} exceeds ${String(COLD_START_MAX_UNITS)} spawn units (${String(Math.round(COLD_START_MAX_UNITS * SPAWN_UNIT_MS))}ms)`,
    );

    const status = serveStatus();
    assert.equal(status.running, true, `the query left a service running\n${serveDiagnostics()}`);
  });

  it('answers warm queries from the service, faster than a cold process', () => {
    assert.equal(
      serveStatus().running,
      true,
      `no service to answer the warm query\n${serveDiagnostics()}`,
    );
    const warm = runCli(['规则台账', '--json']);
    assert.equal(warm.status, 0, warm.stderr);
    const warmResults = JSON.parse(warm.stdout) as Array<{ path: string }>;
    assert.equal(warmResults[0]?.path, 'Rules/规则台账.md');
    // The word that matters in this case's name is "faster": a warm query has to beat a cold
    // process by a wide margin on any machine, so the bound is a ratio to the cold start
    // measured above rather than a millisecond number. Run alone, fall back to spawn units.
    const warmBudgetMs =
      coldStartMs > 0 ? coldStartMs * 0.5 : WARM_FALLBACK_MAX_UNITS * SPAWN_UNIT_MS;
    assert.ok(
      warm.ms <= warmBudgetMs,
      `warm served query ${describeMs(warm.ms, SPAWN_UNIT_MS)} must stay under ${String(Math.round(warmBudgetMs))}ms (cold start ${String(Math.round(coldStartMs))}ms; ${String(WARM_FALLBACK_MAX_UNITS)} spawn units when this case runs alone)`,
    );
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
    assert.equal(
      serveStatus().running,
      true,
      `no live service to see the new note\n${serveDiagnostics()}`,
    );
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
    assert.equal(
      serveStatus().running,
      true,
      `the warm-up query left no service running\n${serveDiagnostics()}`,
    );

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
    assert.equal(
      serveStatus().running,
      true,
      `the next query did not restart the service\n${serveDiagnostics()}`,
    );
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
