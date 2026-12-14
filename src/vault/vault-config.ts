import { existsSync, statSync } from 'node:fs';
import path from 'node:path';
import { readVaultLocator } from '../storage/vault-locator.js';

export function validateVaultPath(vaultPath: string | undefined): asserts vaultPath is string {
  if (vaultPath === undefined) {
    throw new Error('OBSIDIAN_VAULT_PATH environment variable is required');
  }
  if (vaultPath.trim().length === 0) {
    throw new Error('OBSIDIAN_VAULT_PATH must name an existing directory (received an empty path)');
  }
  let isDirectory = false;
  try {
    isDirectory = statSync(vaultPath).isDirectory();
  } catch {
    // Convert missing/unreadable paths to a stable startup diagnostic below.
  }
  if (!isDirectory) {
    throw new Error(`OBSIDIAN_VAULT_PATH must name an existing directory: ${vaultPath}`);
  }
}

/** Walk up from cwd looking for a file/dir with the given name. Returns the containing dir or undefined. */
function walkUpFind(name: string): string | undefined {
  let dir = process.cwd();
  while (true) {
    if (existsSync(path.join(dir, name))) return dir;
    const parent = path.dirname(dir);
    if (parent === dir) return undefined;
    dir = parent;
  }
}

/** The vault that owns an index file: parent of a `.bmd` container, else the file's dir. */
function vaultForDbFile(dbFile: string): string {
  const parent = path.dirname(dbFile);
  return path.basename(parent) === '.bmd' ? path.dirname(parent) : parent;
}

interface DiscoveredIndex {
  dbFile: string;
  vault: string;
}

/**
 * Walk up from cwd to the nearest directory that owns an index. Recognises both
 * the legacy `<dir>/.bmd.db` and the collected `<dir>/.bmd/.bmd.db`; the `.bmd`
 * container must never be mistaken for the vault itself.
 */
function findIndexFromCwd(): DiscoveredIndex | undefined {
  let dir = process.cwd();
  while (true) {
    for (const candidate of [path.join(dir, '.bmd', '.bmd.db'), path.join(dir, '.bmd.db')]) {
      if (existsSync(candidate)) return { dbFile: candidate, vault: vaultForDbFile(candidate) };
    }
    const parent = path.dirname(dir);
    if (parent === dir) return undefined;
    dir = parent;
  }
}

/** Select the vault; defaults are restored later from its actual database connection. */
export function discoverConfig(dbPathOpt?: string): void {
  const explicitVault = process.env.OBSIDIAN_VAULT_PATH;
  if (explicitVault !== undefined) {
    validateVaultPath(explicitVault);
    return;
  }

  let dbFile: string | undefined = dbPathOpt;
  let discoveredVault: string | undefined;
  if (!dbFile) {
    const found = findIndexFromCwd();
    if (found) {
      dbFile = found.dbFile;
      discoveredVault = found.vault;
    }
  }

  if (!dbFile) {
    const inferredVault = walkUpFind('.obsidian');
    if (inferredVault) {
      process.env.OBSIDIAN_VAULT_PATH = inferredVault;
      return;
    }
    throw new Error(
      'Could not find .bmd.db\n' +
        'Run this command from inside your Obsidian vault, use --db <path>, or set OBSIDIAN_VAULT_PATH.',
    );
  }

  try {
    // A locator supplies only the target vault, never its provider or ignore defaults.
    process.env.OBSIDIAN_VAULT_PATH =
      readVaultLocator(dbFile) || discoveredVault || vaultForDbFile(dbFile);
  } catch {
    // DB unreadable — let normal startup errors surface without inventing a target.
  }
}
