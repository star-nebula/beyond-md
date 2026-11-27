/**
 * eval/benchmark-serve.ts — measure the local query service against the
 * in-process CLI baseline on the same five queries.
 *
 * Usage:
 *   npx tsx eval/benchmark-serve.ts [--workdir <dir>] [--repeat 3]
 *
 * The script only reads an existing index (never writes one): it runs the four
 * modes over five fixed queries in-process, then through the resident service,
 * then measures one cold start and one forced fallback per mode.
 */
import { spawnSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CLI = path.join(repoRoot, 'dist/src/cli.js');

const QUERIES = [
  'RRF 融合排名',
  '规则台账',
  '功夫熊猫 视频',
  '平衡二叉树 构造',
  '广东省公务员职位表',
] as const;

const MODES = ['fulltext', 'hybrid', 'semantic'] as const;
const STATUS_LABEL = 'status';

interface Args {
  repeat: number;
  resultsDir: string;
}

function parseArgs(): Args {
  const argv = process.argv.slice(2);
  const get = (flag: string): string | undefined => {
    const index = argv.indexOf(flag);
    return index === -1 ? undefined : argv[index + 1];
  };
  return {
    repeat: Number(get('--repeat') ?? 3),
    resultsDir: get('--results') ?? path.join(repoRoot, 'eval/results'),
  };
}

interface Timing {
  label: string;
  values: number[];
}

function median(values: number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 0
    ? ((sorted[middle - 1] ?? 0) + (sorted[middle] ?? 0)) / 2
    : (sorted[middle] ?? 0);
}

/** One CLI invocation with wall-clock timing and its own exit status. */
function run(
  args: string[],
  extraEnv: Record<string, string> = {},
): {
  ms: number;
  status: number;
  stderr: string;
} {
  const started = performance.now();
  const result = spawnSync(process.execPath, [CLI, ...args], {
    encoding: 'utf-8',
    cwd: repoRoot,
    timeout: 30_000,
    env: { ...process.env, ...extraEnv },
  });
  return {
    ms: performance.now() - started,
    status: result.status ?? 1,
    stderr: result.stderr ?? '',
  };
}

function measure(label: string, repeat: number, invoke: (index: number) => number): Timing {
  const values: number[] = [];
  for (let index = 0; index < repeat; index++) values.push(invoke(index));
  return { label, values };
}

function fmt(value: number): string {
  return `${Math.round(value)}ms`;
}

function summarize(timings: Timing[]): string {
  const lines = ['| path | work | median | min | max |', '| --- | --- | --- | --- | --- |'];
  for (const timing of timings) {
    lines.push(
      `| ${timing.label} | ${String(timing.values.length)} runs | ${fmt(median(timing.values))} | ${fmt(Math.min(...timing.values))} | ${fmt(Math.max(...timing.values))} |`,
    );
  }
  return lines.join('\n');
}

function main(): void {
  const { repeat, resultsDir } = parseArgs();

  console.log('[benchmark] warming the service (one query)...');
  run(['规则台账', '--json']);

  const timings: Timing[] = [];

  for (const label of [STATUS_LABEL, ...MODES]) {
    const work = label === STATUS_LABEL ? 'status' : label;
    timings.push(
      measure(
        `in-process ${work}`,
        repeat,
        () => run(label === STATUS_LABEL ? ['status'] : [QUERIES[0], '--mode', label, '--json']).ms,
      ),
    );
  }

  const served: Timing[] = [];
  for (const mode of MODES) {
    for (const query of QUERIES) {
      served.push(
        measure(`served ${mode} ${query}`, repeat, () => run([query, '--mode', mode, '--json']).ms),
      );
    }
  }

  const servedMedians = served.map((timing) => median(timing.values));
  const averageServed = servedMedians.reduce((sum, value) => sum + value, 0) / servedMedians.length;

  console.log(
    `\n[benchmark] served queries (${String(QUERIES.length)} × ${String(MODES.length)} × ${String(repeat)})`,
  );
  for (const timing of served) {
    console.log(`  ${timing.label.padEnd(34)} median=${fmt(median(timing.values))}`);
  }
  console.log(`  average median across all served runs: ${fmt(averageServed)}`);

  const fallback = serveDisabledRuns(repeat);
  const cold = coldStartRun();

  const report = [
    `# bmd serve benchmark — ${new Date().toISOString()}`,
    '',
    'Queries: ' + QUERIES.join(' / '),
    '',
    '## Baseline (in-process, no service)',
    '',
    summarize(timings),
    '',
    '## Served (hot service)',
    '',
    summarize(served),
    '',
    `Average served median: ${fmt(averageServed)}`,
    '',
    '## Cold start (service stopped before the query)',
    '',
    summarize(cold),
    '',
    '## Fallback (BMD_SERVE_DISABLED=1)',
    '',
    summarize(fallback),
    '',
  ].join('\n');

  mkdirSync(resultsDir, { recursive: true });
  const out = path.join(resultsDir, `serve-benchmark-${Date.now()}.md`);
  writeFileSync(out, report, 'utf8');
  console.log(`\n[benchmark] wrote ${path.relative(repoRoot, out)}`);
}

function serveDisabledRuns(repeat: number): Timing[] {
  return MODES.map((mode) =>
    measure(
      `fallback ${mode}`,
      repeat,
      () => run([QUERIES[0], '--mode', mode, '--json'], { BMD_SERVE_DISABLED: '1' }).ms,
    ),
  );
}

function coldStartRun(): Timing[] {
  const values: number[] = [];
  for (const mode of MODES) {
    run(['serve', '--stop']);
    values.push(run([QUERIES[0], '--mode', mode, '--json']).ms);
  }
  return [{ label: 'cold start (one query after stop)', values }];
}

main();
