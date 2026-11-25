import { statSync } from 'node:fs';
import path from 'node:path';

export const MAX_READ_BYTES = 256 * 1024;

/** Layers an agent may read without special handling. */
export const ALLOWED_ROOTS = ['Wiki', 'Rules', 'Templates', 'Inbox'] as const;

/** Raw-source layers: opened only through an explicit single-file path. */
export const EXPLICIT_ONLY_ROOTS = [
  'Resources',
  'Output',
  'output',
  'Archive',
  '.raw_sessions',
] as const;

/** Never readable through this interface, for any reason. */
export const DENIED_ROOTS = [
  'AboutMe',
  'Interview',
  'Attachments',
  'raw_sessions',
  'reme',
  '.obsidian',
  '.trash',
  '.backup',
  '.oss-staging',
  '.sync_temp_dir',
  'Canvas',
] as const;

export const TEXT_SUFFIXES = new Set(['.md', '.base', '.txt', '.json', '.yaml', '.yml', '.csv']);

export type ReadPolicyResult =
  | { ok: true; absolutePath: string; relativePath: string; bytes: number; layer: string }
  | { ok: false; error: string };

export function checkSingleFileRead(vaultPath: string, relativePath: string): ReadPolicyResult {
  const raw = (relativePath ?? '').trim().replaceAll('\\', '/');
  if (!raw) return { ok: false, error: 'path is required' };

  const vaultRoot = path.resolve(vaultPath);
  const candidate = path.resolve(vaultRoot, raw);
  const relative = path.relative(vaultRoot, candidate);
  if (relative.startsWith('..') || path.isAbsolute(relative)) {
    return { ok: false, error: `path escapes the vault: ${relativePath}` };
  }

  const segments = relative.split(/[\\/]/).filter(Boolean);
  const top = segments[0] ?? '';
  if ((DENIED_ROOTS as readonly string[]).includes(top)) {
    return { ok: false, error: `layer is not readable through this interface: ${top}` };
  }
  const allowed: readonly string[] = [...ALLOWED_ROOTS, ...EXPLICIT_ONLY_ROOTS];
  if (!allowed.includes(top)) {
    return { ok: false, error: `layer is outside the allowed set: ${top}` };
  }

  let stat;
  try {
    stat = statSync(candidate);
  } catch {
    return { ok: false, error: `file not found: ${relativePath}` };
  }
  if (stat.isDirectory()) {
    return { ok: false, error: 'resource_open accepts a single file, not a directory' };
  }
  if (stat.size > MAX_READ_BYTES) {
    return {
      ok: false,
      error: `file is too large to read through this interface: ${stat.size} bytes > ${MAX_READ_BYTES}`,
    };
  }
  if (!TEXT_SUFFIXES.has(path.extname(candidate).toLowerCase())) {
    return {
      ok: false,
      error: `refusing to read non-text file: ${path.extname(candidate) || '<none>'}`,
    };
  }

  return {
    ok: true,
    absolutePath: candidate,
    relativePath: segments.join('/'),
    bytes: stat.size,
    layer: top,
  };
}

/** A path is denied by layer alone, independent of whether the index contains it. */
export function isDeniedPath(relativePath: string): boolean {
  const top = (relativePath ?? '').replaceAll('\\', '/').split('/').filter(Boolean)[0] ?? '';
  return (DENIED_ROOTS as readonly string[]).includes(top);
}

/** Raw layers are returned verbatim, matching vault_read.py resource semantics. */
export function isExplicitOnlyPath(relativePath: string): boolean {
  const top = (relativePath ?? '').replaceAll('\\', '/').split('/').filter(Boolean)[0] ?? '';
  return (EXPLICIT_ONLY_ROOTS as readonly string[]).includes(top);
}
