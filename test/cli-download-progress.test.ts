import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { it } from 'vitest';

const root = fileURLToPath(new URL('../', import.meta.url));
const cli = path.join(root, 'dist/src/cli.js');
const preload = new URL('../dist/test/fixtures/download-progress-preload.js', import.meta.url).href;

it.each([
  { name: 'interactive search', args: ['search', 'links'], visible: true },
  { name: 'JSON search', args: ['search', 'links', '--json'], visible: false },
  { name: 'path output', args: ['search', 'links', '--only-paths'], visible: false },
  { name: 'absolute paths', args: ['search', 'links', '--only-absolute-paths'], visible: false },
  { name: 'file reindex JSON', args: ['reindex', 'note.md'], visible: false },
  { name: 'pipe', args: ['search', 'links'], visible: false, pipe: true },
])('keeps model download output appropriate for $name', ({ args, visible, pipe }) => {
  const vault = fs.mkdtempSync(path.join(os.tmpdir(), 'ohs-cli-progress-'));
  try {
    fs.writeFileSync(path.join(vault, 'note.md'), '# Links\nInternal links connect notes.');
    const result = spawnSync(process.execPath, ['--import', preload, cli, ...args], {
      cwd: root,
      encoding: 'utf8',
      timeout: 15_000,
      env: {
        ...process.env,
        OBSIDIAN_VAULT_PATH: vault,
        OPENAI_API_KEY: '',
        OPENAI_BASE_URL: '',
        OPENAI_EMBEDDING_MODEL: '',
        LOCAL_EMBEDDING_MODEL: 'Xenova/multilingual-e5-small',
        OHS_TEST_PIPE: pipe ? '1' : '0',
      },
    });
    // A fresh vault has no index, so search has no matches: C9 reserves 0 for matches.
    assert.equal(result.status, args[0] === 'search' ? 1 : 0, result.stderr);
    assert.equal(result.stderr.includes('Downloading embedding model'), visible, result.stderr);
    assert.ok(!result.stdout.includes('Downloading'));
    if (args.includes('--json') || args[0] === 'reindex') JSON.parse(result.stdout);
    if (visible) assert.ok(result.stderr.endsWith('\r\x1b[2K'));
  } finally {
    fs.rmSync(vault, { recursive: true, force: true });
  }
});
