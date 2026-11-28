import { readFileSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';

/**
 * Per-vault settings that belong to the user, not to the environment. Kept next
 * to the index database (`.bmd.db-settings.json`, ignored by `.bmd.db*`) so the
 * choice survives shell restarts and is not baked into `OBSIDIAN_IGNORE_PATTERNS`.
 */
export interface VaultSettings {
  /** Indexable types (`md`, `pdf`, `video`, …) the user turned off. */
  disabledTypes: string[];
}

const EMPTY: VaultSettings = { disabledTypes: [] };

let cache: { file: string; mtimeMs: number; size: number; value: VaultSettings } | null = null;

export function vaultSettingsPath(vaultPath: string): string {
  return path.join(vaultPath, '.bmd.db-settings.json');
}

export function normalizeTypes(values: readonly unknown[]): string[] {
  const seen = new Set<string>();
  for (const value of values) {
    if (typeof value !== 'string') continue;
    const type = value.trim().toLowerCase();
    if (type) seen.add(type);
  }
  return [...seen].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
}

export function readVaultSettings(vaultPath: string): VaultSettings {
  const file = vaultSettingsPath(vaultPath);
  let stat;
  try {
    stat = statSync(file);
  } catch {
    cache = null;
    return EMPTY;
  }
  if (cache && cache.file === file && cache.mtimeMs === stat.mtimeMs && cache.size === stat.size) {
    return cache.value;
  }
  let value = EMPTY;
  try {
    const parsed = JSON.parse(readFileSync(file, 'utf-8')) as { disabledTypes?: unknown };
    if (parsed && Array.isArray(parsed.disabledTypes)) {
      value = { disabledTypes: normalizeTypes(parsed.disabledTypes) };
    }
  } catch {
    // A hand-edited or half-written file must not break indexing; fall back to
    // "nothing disabled" and let the next write repair it.
    value = EMPTY;
  }
  cache = { file, mtimeMs: stat.mtimeMs, size: stat.size, value };
  return value;
}

export function writeVaultSettings(vaultPath: string, settings: VaultSettings): VaultSettings {
  const value: VaultSettings = { disabledTypes: normalizeTypes(settings.disabledTypes) };
  writeFileSync(vaultSettingsPath(vaultPath), `${JSON.stringify(value, null, 2)}\n`, 'utf-8');
  cache = null;
  return value;
}
