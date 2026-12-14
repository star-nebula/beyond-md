import Database from 'better-sqlite3';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, it, vi } from 'vitest';
import { config } from '../src/runtime/config.js';
import {
  readVaultSettings,
  vaultSettingsPath,
  writeVaultSettings,
} from '../src/runtime/vault-settings.js';
import { discoverConfig } from '../src/vault/vault-config.js';
import { sandboxDir } from './helpers/sandbox.js';

let vault: string;
let bmdDir: string;

beforeEach(() => {
  vault = sandboxDir('ohs-index-layout-');
  bmdDir = path.join(vault, '.bmd');
  vi.stubEnv('OBSIDIAN_VAULT_PATH', vault);
  vi.stubEnv('OBSIDIAN_BMD_DIR', undefined);
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

describe('index artefact layout', () => {
  it('keeps the legacy vault-root database when nothing is configured', () => {
    assert.equal(config.bmdDir, undefined);
    assert.equal(config.dbPath, path.join(vault, '.bmd.db'));
  });

  it('moves the database into OBSIDIAN_BMD_DIR when it is set', () => {
    vi.stubEnv('OBSIDIAN_BMD_DIR', bmdDir);
    assert.equal(config.bmdDir, bmdDir);
    assert.equal(config.dbPath, path.join(bmdDir, '.bmd.db'));
  });

  it('writes the extraction cache into <bmdDir>/cache under the collected layout', async () => {
    vi.stubEnv('OBSIDIAN_BMD_DIR', bmdDir);
    const note = path.join(vault, 'note.txt');
    writeFileSync(note, 'collected layout body', 'utf8');
    const { extractDocument } = await import('../src/content/document-source.js');
    const doc = await extractDocument(note);
    assert.equal(doc.text, 'collected layout body');
    const cacheDir = path.join(bmdDir, 'cache');
    assert.ok(existsSync(cacheDir), 'expected <bmdDir>/cache to exist');
    assert.ok(readdirSync(cacheDir).some((name) => name.endsWith('.json')));
    assert.equal(existsSync(path.join(vault, '.bmd.db-cache')), false);
  });

  it('keeps the legacy cache directory when nothing is configured', async () => {
    const note = path.join(vault, 'legacy.txt');
    writeFileSync(note, 'legacy layout body', 'utf8');
    const { extractDocument } = await import('../src/content/document-source.js');
    await extractDocument(note);
    assert.ok(existsSync(path.join(vault, '.bmd.db-cache')));
    assert.equal(existsSync(path.join(bmdDir, 'cache')), false);
  });
});

describe('discovering a collected index without environment variables', () => {
  it('reports the vault (parent of .bmd), not the .bmd container', () => {
    vi.stubEnv('OBSIDIAN_VAULT_PATH', undefined);
    vi.stubEnv('OBSIDIAN_BMD_DIR', undefined);
    mkdirSync(bmdDir, { recursive: true });
    const db = new Database(path.join(bmdDir, '.bmd.db'));
    db.exec('CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT NOT NULL)');
    db.close();
    vi.spyOn(process, 'cwd').mockReturnValue(vault);
    discoverConfig();
    assert.equal(process.env.OBSIDIAN_VAULT_PATH, vault);
    assert.equal(config.dbPath, path.join(bmdDir, '.bmd.db'));
  });
});

describe('vault settings across the layout migration', () => {
  it('falls back to the legacy vault-root settings file but writes to the collected one', () => {
    vi.stubEnv('OBSIDIAN_BMD_DIR', bmdDir);
    const legacyFile = path.join(vault, '.bmd.db-settings.json');
    writeFileSync(legacyFile, JSON.stringify({ disabledTypes: ['pdf'] }), 'utf8');
    assert.deepEqual(readVaultSettings(vault).disabledTypes, ['pdf']);
    const saved = writeVaultSettings(vault, { disabledTypes: ['TXT', ' txt '] });
    assert.deepEqual(saved.disabledTypes, ['txt']);
    const newFile = path.join(bmdDir, '.bmd.db-settings.json');
    assert.equal(vaultSettingsPath(vault), newFile);
    assert.ok(existsSync(newFile));
    const written = JSON.parse(readFileSync(newFile, 'utf8')) as { disabledTypes: string[] };
    assert.deepEqual(written.disabledTypes, ['txt']);
  });

  it('prefers the collected settings file when both exist', () => {
    vi.stubEnv('OBSIDIAN_BMD_DIR', bmdDir);
    mkdirSync(bmdDir, { recursive: true });
    writeFileSync(
      path.join(vault, '.bmd.db-settings.json'),
      JSON.stringify({ disabledTypes: ['pdf'] }),
    );
    writeFileSync(
      path.join(bmdDir, '.bmd.db-settings.json'),
      JSON.stringify({ disabledTypes: ['doc'] }),
    );
    assert.deepEqual(readVaultSettings(vault).disabledTypes, ['doc']);
  });

  it('keeps reading vault-root settings in the legacy layout', () => {
    writeFileSync(
      path.join(vault, '.bmd.db-settings.json'),
      JSON.stringify({ disabledTypes: ['video'] }),
    );
    assert.deepEqual(readVaultSettings(vault).disabledTypes, ['video']);
    assert.equal(vaultSettingsPath(vault), path.join(vault, '.bmd.db-settings.json'));
  });
});
