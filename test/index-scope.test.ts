import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, it } from 'vitest';

const vaultDir = mkdtempSync(path.join(tmpdir(), 'bmd-scope-test-'));
process.env.OBSIDIAN_VAULT_PATH = vaultDir;

const { shouldIndexFile, pathType } = await import('../src/indexing/index-scope.js');
const { readVaultSettings, writeVaultSettings, vaultSettingsPath } =
  await import('../src/runtime/vault-settings.js');
const { extensionsForType } = await import('../src/content/source-formats.js');

describe('vault settings', () => {
  it('defaults to nothing disabled and normalizes input', () => {
    assert.deepEqual(readVaultSettings(vaultDir).disabledTypes, []);
    const saved = writeVaultSettings(vaultDir, { disabledTypes: ['PDF', ' pdf ', 'txt'] });
    assert.deepEqual(saved.disabledTypes, ['pdf', 'txt']);
  });

  it('survives a hand-edited broken file', () => {
    const file = vaultSettingsPath(vaultDir);
    writeFileSync(file, '{ not json', 'utf-8');
    assert.deepEqual(readVaultSettings(vaultDir).disabledTypes, []);
  });

  it('maps every type to real extensions', () => {
    assert.deepEqual(extensionsForType('md'), ['.md']);
    assert.ok(extensionsForType('video').includes('.mp4'));
    assert.ok(extensionsForType('doc').includes('.doc'));
  });
});

describe('index scope', () => {
  beforeAll(() => writeVaultSettings(vaultDir, { disabledTypes: ['video'] }));
  afterAll(() => rmSync(vaultDir, { recursive: true, force: true }));

  it('labels paths by type', () => {
    assert.equal(pathType('a/b.md'), 'md');
    assert.equal(pathType('a/b.pdf'), 'pdf');
    assert.equal(pathType('a/b.mp4'), 'video');
  });

  it('drops files whose type the user turned off', () => {
    assert.equal(shouldIndexFile('notes/a.md'), true);
    assert.equal(shouldIndexFile('docs/a.pdf'), true);
    assert.equal(shouldIndexFile('media/a.mp4'), false);
  });

  it('still rejects unknown formats', () => {
    assert.equal(shouldIndexFile('a.png'), false);
    assert.equal(shouldIndexFile('a.zip'), false);
  });

  it('honours a later re-enable', () => {
    writeVaultSettings(vaultDir, { disabledTypes: [] });
    assert.equal(shouldIndexFile('media/a.mp4'), true);
  });
});
