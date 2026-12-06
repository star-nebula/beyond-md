import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { localModelEnv } from './run-command.mjs';

const TIMEOUT = 180_000;
const note = 'notes/Astronomy.md';
const hidden = 'packagedhiddenneedle';
const contentPattern = String.raw`/%%[\s\S]*?%%/g`;
const startupWarnings =
  /^(?:bmd: (?:Native module failed:|native install|(?:better-sqlite3|sqlite-vec) requires manual recovery)|npm warn (?:config|deprecated|install-scripts)\b|\[warn\] Invalid or unreadable local inference settings;)/im;
function assertSearch(results) {
  assert.ok(
    Array.isArray(results) && results.some((item) => item.path === note),
    JSON.stringify(results),
  );
}
function assertStatus(status) {
  assert.equal(status.total, 4);
  assert.equal(status.failed_chunks, 0);
  assert.equal(status.api_base_url, null);
  assert.equal(status.model, 'local:Xenova/multilingual-e5-small');
  assert.equal(status.embedding_dim, 384);
  assert.equal(status.context_length, 512);
  assert.equal(status.chunk_tokens, 512);
}

const sleepSync = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

function runInstalledCli(cli, env, args) {
  return spawnSync(process.execPath, [cli, ...args], {
    env,
    cwd: env.OBSIDIAN_VAULT_PATH,
    encoding: 'utf8',
    timeout: 30_000,
  });
}

/**
 * The packaged query commands auto-spawn a detached `bmd watch` (BMD-43) whose cwd is
 * this vault, and Windows refuses to delete a directory that is still a live process's
 * working directory or that still maps a native module loaded by such a process. Stop
 * the watcher through the same installed CLI this smoke exercised, then wait for the
 * process to be gone.
 */
function stopDetachedWatcher(cli, env) {
  const before = runInstalledCli(cli, env, ['watch', '--status']);
  const beforeOutput = String(before.stdout ?? '').trim();
  let pid;
  try {
    pid = JSON.parse(beforeOutput).pid;
  } catch {
    pid = undefined;
  }
  if (!Number.isInteger(pid)) {
    console.log(`  cleanup: watch --status -> ${beforeOutput}`);
    return;
  }
  const stopped = runInstalledCli(cli, env, ['watch', '--stop']);
  process.stdout.write(`  cleanup: ${String(stopped.stdout ?? '').trim()}\n`);
  const deadline = Date.now() + 15_000;
  while (Date.now() < deadline) {
    try {
      process.kill(pid, 0);
    } catch {
      break;
    }
    sleepSync(100);
  }
  const after = runInstalledCli(cli, env, ['watch', '--status']);
  console.log(`  cleanup: watch --status -> ${String(after.stdout ?? '').trim()}`);
}

/**
 * The packaged search command auto-spawns a detached `bmd serve --run` whose cwd is
 * this vault (src/runtime/serve-state.ts), and Windows refuses to delete a directory
 * that is still a live process's working directory. Stop that service through the
 * same installed CLI this smoke exercised, then wait for the process to be gone.
 */
function stopDetachedServe(cli, env) {
  const before = runInstalledCli(cli, env, ['serve', '--status']);
  const beforeOutput = String(before.stdout ?? '').trim();
  let pid;
  try {
    pid = JSON.parse(beforeOutput).pid;
  } catch {
    pid = undefined;
  }
  if (!Number.isInteger(pid)) {
    console.log(`  cleanup: serve --status -> ${beforeOutput}`);
    return;
  }
  const stopped = runInstalledCli(cli, env, ['serve', '--stop']);
  process.stdout.write(`  cleanup: ${String(stopped.stdout ?? '').trim()}\n`);
  const deadline = Date.now() + 15_000;
  while (Date.now() < deadline) {
    try {
      process.kill(pid, 0);
    } catch {
      break;
    }
    sleepSync(100);
  }
  const after = runInstalledCli(cli, env, ['serve', '--status']);
  console.log(`  cleanup: serve --status -> ${String(after.stdout ?? '').trim()}`);
}

/** Remove the vault, tolerating the short window where Windows still holds the cwd. */
function removeVault(root) {
  const deadline = Date.now() + 15_000;
  for (;;) {
    try {
      rmSync(root, { recursive: true, force: true });
      return;
    } catch (error) {
      const code = error?.code;
      const retriable = code === 'EPERM' || code === 'EBUSY' || code === 'ENOTEMPTY';
      if (!retriable || Date.now() > deadline) throw error;
      sleepSync(100);
    }
  }
}

export async function smokeProcess(packageRoot, inheritedEnv = process.env) {
  const root = mkdtempSync(path.join(tmpdir(), 'bmd-packaged-process-'));
  const cli = path.join(packageRoot, 'dist/src/cli.js');
  const env = {
    ...localModelEnv(inheritedEnv),
    BMD_WATCH_DISABLED: '1',
    OBSIDIAN_VAULT_PATH: root,
    XDG_CACHE_HOME: path.join(root, '.cache'),
    OBSIDIAN_PREFIX: '',
    OBSIDIAN_INCLUDE_PATTERNS: '',
    OBSIDIAN_IGNORE_PATTERNS: '.cache/**',
    OBSIDIAN_RESPECT_GITIGNORE: 'false',
    OBSIDIAN_CONTENT_IGNORE_PATTERNS: '',
  };
  delete env.OBSIDIAN_CHUNK_TOKENS;
  let primaryError;
  try {
    mkdirSync(path.join(root, 'notes'));
    mkdirSync(path.join(root, 'kitchen'));
    const original = `---\ntags: [science, focus]\nstatus: active\n---\n# Astronomy\nAstronomy studies planets and stars in the universe. Telescopes observe distant planets and galaxies. See [[Stars]].\n%%${hidden}%%\n`;
    writeFileSync(path.join(root, note), original);
    writeFileSync(
      path.join(root, 'notes/Stars.md'),
      '# Stars\nStars are luminous spheres of plasma. Astronomy studies their light, mass and life cycles across the universe.\n',
    );
    writeFileSync(
      path.join(root, 'notes/Orbits.md'),
      '# Orbits\nPlanets follow elliptical orbits around the sun. Gravity determines orbital trajectories and astronomical periods.\n',
    );
    writeFileSync(
      path.join(root, 'kitchen/Bread.md'),
      '# Bread\nBread is baked with flour, water and yeast. Knead the dough and let it rise before baking in a hot kitchen oven.\n',
    );
    const run = (args, json = true, overrides = {}, expectedStatus = 0) => {
      const result = spawnSync(process.execPath, [cli, ...args], {
        env: { ...env, ...overrides },
        cwd: root,
        encoding: 'utf8',
        timeout: TIMEOUT,
      });
      assert.equal(result.error, undefined, result.error?.message);
      assert.doesNotMatch(result.stderr, startupWarnings);
      assert.equal(result.status, expectedStatus, `${args.join(' ')}\n${result.stderr}`);
      if (args[0] === 'reindex' || args[0] === 'status')
        assert.doesNotMatch(result.stderr, /\[warn\]|chunk.*reindex --force/i);
      return json ? JSON.parse(result.stdout) : result.stdout;
    };
    run(['reindex'], false);
    assertStatus(run(['status']));
    assertStatus(run(['status'], true, { OBSIDIAN_VAULT_PATH: undefined }));
    assertStatus(
      run(['--db', path.join(root, '.bmd.db'), 'status'], true, {
        OBSIDIAN_VAULT_PATH: undefined,
      }),
    );
    for (const mode of ['hybrid', 'semantic', 'fulltext', 'title'])
      assertSearch(run(['search', 'astronomy', '--mode', mode, '--json']));
    const filtered = run([
      'search',
      'astronomy',
      '--mode',
      'fulltext',
      '--scope',
      'notes/',
      '--tag',
      'focus',
      '--frontmatter',
      'status:active',
      '--json',
    ]);
    assert.deepEqual(
      filtered.map((item) => item.path),
      [note],
    );
    assertSearch(run(['search', '--path', note, '--related', '--json']));
    const similar = run(['search', '--path', note, '--json']);
    assert.ok(similar.some((item) => item.path === 'notes/Orbits.md'));
    assert.ok(similar.every((item) => item.path !== note));
    const read = run(['read', note, '--json']);
    assert.equal(read[0].path, note);
    assert.match(read[0].content, /planets/);
    assertSearch(run(['search', hidden, '--mode', 'fulltext', '--json']));
    env.OBSIDIAN_CONTENT_IGNORE_PATTERNS = contentPattern;
    run(['reindex'], false);
    assert.deepEqual(run(['search', hidden, '--mode', 'fulltext', '--json'], true, {}, 1), []);
    assert.ok(run(['read', note, '--json'])[0].content.includes(hidden));
    assert.equal(
      run(['read', note, '--raw'], false, { OBSIDIAN_CONTENT_IGNORE_PATTERNS: '/[/g' }),
      original,
    );
    env.OBSIDIAN_CONTENT_IGNORE_PATTERNS = '';
    run(['reindex'], false);
    assertSearch(run(['search', hidden, '--mode', 'fulltext', '--json']));
    console.log('installed CLI smoke passed');
  } catch (error) {
    primaryError = error;
  }
  try {
    stopDetachedWatcher(cli, env);
    stopDetachedServe(cli, env);
    removeVault(root);
  } catch (cleanupError) {
    // Cleanup must never mask the smoke's own failure; only a successful run reports it.
    if (primaryError === undefined) throw cleanupError;
    console.error(
      `cleanup after failure also failed: ${
        cleanupError instanceof Error ? cleanupError.message : String(cleanupError)
      }`,
    );
  }
  if (primaryError !== undefined) throw primaryError;
}
