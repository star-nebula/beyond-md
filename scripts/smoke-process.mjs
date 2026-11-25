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
export async function smokeProcess(packageRoot, inheritedEnv = process.env) {
  const root = mkdtempSync(path.join(tmpdir(), 'bmd-packaged-process-'));
  const cli = path.join(packageRoot, 'dist/src/cli.js');
  const env = {
    ...localModelEnv(inheritedEnv),
    OBSIDIAN_VAULT_PATH: root,
    XDG_CACHE_HOME: path.join(root, '.cache'),
    OBSIDIAN_PREFIX: '',
    OBSIDIAN_INCLUDE_PATTERNS: '',
    OBSIDIAN_IGNORE_PATTERNS: '.cache/**',
    OBSIDIAN_RESPECT_GITIGNORE: 'false',
    OBSIDIAN_CONTENT_IGNORE_PATTERNS: '',
  };
  delete env.OBSIDIAN_CHUNK_TOKENS;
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
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}
