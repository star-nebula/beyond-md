/**
 * End-to-end tests for `bmd outline`, `bmd find` and `bmd grep`.
 *
 * Runs the compiled `dist/src/cli.js` (the checked-in CLI imports work only from
 * that layout). Run `node node_modules/typescript/bin/tsc` first if dist/ is stale.
 */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, it, vi } from 'vitest';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.join(__dirname, '..');
const CLI = path.join(ROOT, 'dist/src/cli.js');
const FIXTURE_VAULT = mkdtempSync(path.join(tmpdir(), 'bmd-inspect-cli-'));

const NOTE = [
  '# 笔记标题',
  '第一段正文',
  '## 小节 A',
  '缓存命中率 target-alpha',
  '## 小节 B',
  'target-alpha 复现',
].join('\n');

const TRANSCRIPT = ['[00:00] 开场白', '', '[00:20] 第二段话题', '[00:40]'].join('\n');

beforeAll(async () => {
  vi.stubEnv('OBSIDIAN_VAULT_PATH', FIXTURE_VAULT);
  const { openDb, initVecTable, upsertNote, closeDb } = await import('./helpers/owned-storage.js');
  openDb();
  try {
    initVecTable(4);
    const note = (notePath: string, content: string, hash: string) =>
      upsertNote({
        path: notePath,
        title: notePath,
        tags: [],
        content,
        mtime: 1,
        hash,
        chunks: [],
      });
    note('Rules/记忆.md', NOTE, 'inspect-note');
    note('Memory/facts/projects/knowledge-vault/state.md', 'project state line', 'inspect-state');
    note('Media/talk.mp4', TRANSCRIPT, 'inspect-media');
  } finally {
    closeDb();
    vi.unstubAllEnvs();
  }
});
afterAll(() => rmSync(FIXTURE_VAULT, { recursive: true, force: true }));

function runCli(args: string[]): { stdout: string; stderr: string; status: number } {
  const result = spawnSync(process.execPath, [CLI, ...args], {
    env: { ...process.env, OBSIDIAN_VAULT_PATH: FIXTURE_VAULT },
    encoding: 'utf-8',
    cwd: ROOT,
    timeout: 20_000,
  });
  return { stdout: result.stdout ?? '', stderr: result.stderr ?? '', status: result.status ?? 1 };
}

describe('bmd outline', () => {
  it('lists headings with their section ranges', () => {
    const { stdout, status } = runCli(['outline', 'Rules/记忆.md']);
    assert.equal(status, 0, stdout);
    assert.deepEqual(stdout.trim().split('\n'), [
      '1  笔记标题  L1-L6',
      '2  小节 A  L3-L4',
      '2  小节 B  L5-L6',
    ]);
  });

  it('emits the JSON shape', () => {
    const { stdout, status } = runCli(['outline', 'Rules/记忆', '--json', '--limit', '1']);
    assert.equal(status, 0, stdout);
    assert.deepEqual(JSON.parse(stdout), {
      path: 'Rules/记忆.md',
      kind: 'md',
      entries: [{ level: 1, title: '笔记标题', line: 1, endLine: 6 }],
    });
  });

  it('renders a transcript timeline with mm:ss stamps', () => {
    const { stdout, status } = runCli(['outline', 'Media/talk.mp4']);
    assert.equal(status, 0, stdout);
    assert.deepEqual(stdout.trim().split('\n'), ['00:00  开场白', '00:20  第二段话题']);
  });

  it('exits 2 for an unknown path', () => {
    const { status, stderr } = runCli(['outline', 'No/Such.md']);
    assert.equal(status, 2);
    assert.match(stderr, /not found in the index/);
  });
});

describe('bmd find', () => {
  it('matches directory names only, so a folder is listed once', () => {
    const { stdout, status } = runCli(['find', 'Memory']);
    assert.equal(status, 0, stdout);
    assert.deepEqual(stdout.trim().split('\n'), ['Memory']);
    const nested = runCli(['find', 'knowledge-vault', '--json']);
    assert.deepEqual(JSON.parse(nested.stdout), ['Memory/facts/projects/knowledge-vault']);
  });

  it('matches files only with --files', () => {
    assert.equal(runCli(['find', 'state', '--json']).stdout.trim(), '[]');
    const { stdout } = runCli(['find', 'state', '--files', '--json']);
    assert.deepEqual(JSON.parse(stdout), ['Memory/facts/projects/knowledge-vault/state.md']);
  });

  it('accepts comma-separated --patterns alongside the positional pattern', () => {
    const { stdout } = runCli(['find', 'zzz-none', '--patterns', 'Rules,Media', '--json']);
    assert.deepEqual(JSON.parse(stdout), ['Media', 'Rules']);
  });

  it('exits 1 when nothing matches', () => {
    const { status } = runCli(['find', 'zzz-none']);
    assert.equal(status, 1);
  });
});

describe('bmd grep', () => {
  it('prints path:line: text for every hit', () => {
    const { stdout, status } = runCli(['grep', 'target-alpha']);
    assert.equal(status, 0, stdout);
    assert.deepEqual(stdout.trim().split('\n'), [
      'Rules/记忆.md:4: 缓存命中率 target-alpha',
      'Rules/记忆.md:6: target-alpha 复现',
    ]);
  });

  it('honours -i and --json', () => {
    const { stdout } = runCli(['grep', 'TARGET-ALPHA', '-i', '--json', '--limit', '1']);
    assert.deepEqual(JSON.parse(stdout), [
      { path: 'Rules/记忆.md', line: 4, text: '缓存命中率 target-alpha' },
    ]);
  });

  it('adds context lines and separates ranges with --', () => {
    const { stdout } = runCli(['grep', '小节 A|project', '-C', '1']);
    const lines = stdout.trim().split('\n');
    assert.ok(lines.includes('--'), stdout);
    assert.ok(lines.includes('Rules/记忆.md-4- 缓存命中率 target-alpha'), stdout);
  });

  it('filters by path prefix', () => {
    const { stdout } = runCli(['grep', 'state', 'Memory/facts/projects', '--only-paths']);
    assert.deepEqual(stdout.trim().split('\n'), ['Memory/facts/projects/knowledge-vault/state.md']);
  });

  it('searches transcript bodies, which a raw-text search cannot reach', () => {
    const { stdout } = runCli(['grep', '开场白', 'Media']);
    assert.equal(stdout.trim(), 'Media/talk.mp4:1: [00:00] 开场白');
  });

  it('exits 1 with no hits and 2 on an invalid regex', () => {
    assert.equal(runCli(['grep', 'zzz-none']).status, 1);
    assert.equal(runCli(['grep', '([a-z']).status, 2);
  });
});
