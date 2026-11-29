#!/usr/bin/env node
/**
 * Counts fixed-duration waits in test code so the number can only ratchet down.
 *
 * A fixed wait ("sleep 100ms, then assert") makes the result depend on machine
 * load. Condition waits (`waitUntil(predicate)`) remove that dependence, so every
 * conversion lowers this count. BASELINE is the measured count on the commit
 * that introduced this check; CI fails when a change raises it.
 *
 * Known blind spots (documented, not silently skipped):
 * - multi-line setTimeout calls are not counted;
 * - a wait wrapped in a local helper is counted at its call site only when the
 *   call takes a literal (`await wait(1500)`); the helper definition itself is
 *   not counted.
 *
 * Usage: node scripts/audit-test-waits.mjs [--json]
 */
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const repoRootArg = process.argv.indexOf('--root');
const repoRoot =
  repoRootArg === -1
    ? path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
    : path.resolve(process.argv[repoRootArg + 1]);

/** Measured after the waitUntil conversions on the branch that added this check. */
const BASELINE = 41;

const ROOTS = ['test', path.join('.ai', 'tests')];
const TEST_FILE = /\.test\.(?:ts|mjs)$/;

const RULES = [
  {
    name: 'setTimeout-literal',
    // setTimeout(fn, N) with a literal delay. 0ms deferrals are not waits, and
    // a callback that contains ')' itself (guards like child.kill(...)) is not
    // matched: the delay must close the call directly.
    pattern: /setTimeout\([^)]*?,\s*([1-9][0-9_]*)\s*[,)]/,
  },
  {
    name: 'sleep-literal',
    // await sleep(100) / wait(1500) / delay(20) — a literal handed to an
    // ms-based helper is the same blind wait even when the loop is elsewhere.
    pattern: /\bawait\s+(?:sleep|wait|delay)\(\s*([1-9][0-9_]*)\s*\)/,
  },
];

function* walk(dir) {
  let entries;
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === 'node_modules') continue;
      yield* walk(full);
    } else if (TEST_FILE.test(entry.name)) {
      yield full;
    }
  }
}

const files = [];
for (const root of ROOTS) {
  for (const file of walk(path.join(repoRoot, root))) files.push(file);
}

const hits = [];
for (const file of files) {
  const lines = readFileSync(file, 'utf8').split(/\r?\n/);
  lines.forEach((line, index) => {
    for (const rule of RULES) {
      const match = rule.pattern.exec(line);
      if (match) {
        hits.push({
          file: path.relative(repoRoot, file).replaceAll('\\', '/'),
          line: index + 1,
          rule: rule.name,
          ms: Number(match[1].replaceAll('_', '')),
        });
        break;
      }
    }
  });
}

const byFile = new Map();
for (const hit of hits) byFile.set(hit.file, (byFile.get(hit.file) ?? 0) + 1);

if (process.argv.includes('--json')) {
  console.log(
    JSON.stringify(
      { total: hits.length, baseline: BASELINE, files: Object.fromEntries(byFile), hits },
      null,
      2,
    ),
  );
} else {
  console.log(`fixed-duration waits: ${hits.length} (baseline ${BASELINE})`);
  for (const [file, count] of [...byFile].sort((a, b) => b[1] - a[1])) {
    console.log(`  ${String(count).padStart(3)}  ${file}`);
  }
}

if (hits.length > BASELINE) {
  console.error(
    `\nFAIL: fixed-duration waits rose from ${BASELINE} to ${hits.length}. ` +
      'Replace the new wait with waitUntil(condition) from test/helpers/wait.ts.',
  );
  process.exit(1);
}
