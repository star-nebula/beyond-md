import { existsSync } from 'node:fs';
import path from 'node:path';

/**
 * Directory that holds bmd's index artefacts (`.bmd.db`, its WAL sidecars, the
 * watcher state, the vault settings, and the extraction cache). Returns
 * `undefined` for the legacy layout that keeps everything in the vault root.
 *
 * Resolution order:
 *  1. `OBSIDIAN_BMD_DIR` when set — the user pinned the directory explicitly.
 *  2. `<vault>/.bmd` when it already contains an index (`.bmd.db`) — this makes a
 *     migrated vault usable with no environment variable at all.
 *  3. otherwise the legacy vault-root layout (returns `undefined`).
 */
export function resolveBmdDir(vaultPath: string): string | undefined {
  const fromEnv = process.env.OBSIDIAN_BMD_DIR?.trim();
  if (fromEnv) return path.resolve(fromEnv);
  const nested = path.join(vaultPath, '.bmd');
  if (existsSync(path.join(nested, '.bmd.db'))) return nested;
  return undefined;
}
