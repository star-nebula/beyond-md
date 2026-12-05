import { readdirSync } from 'node:fs';
import path from 'node:path';
import { isIndexableSource, sourceLabel } from '../content/source-formats.js';
import { createIgnorePolicy } from '../vault/ignore.js';
import { getDb } from './db.js';

interface TypeCount {
  type: string;
  count: number;
}

export interface EmptyNote {
  path: string;
  type: string;
}

export interface ParseFailure {
  path: string;
  type: string;
  code: string | null;
  message: string;
  attempts: number;
  last_failed_at: string;
}

/** Indexed note count per type, Markdown first then by count desc. */
function countNotesByType(): TypeCount[] {
  const rows = getDb().prepare('SELECT path FROM notes').all() as Array<{ path: string }>;
  const counts = new Map<string, number>();
  for (const { path } of rows) {
    const type = sourceLabel(path);
    counts.set(type, (counts.get(type) ?? 0) + 1);
  }
  return [...counts.entries()]
    .map(([type, count]) => ({ type, count }))
    .sort((a, b) => (a.type === 'md' ? -1 : b.type === 'md' ? 1 : b.count - a.count));
}

/** Indexed note count per type, including the ones that produced no text. */
export function countIndexedByType(): Map<string, number> {
  const counts = new Map<string, number>();
  for (const { type, count } of countNotesByType()) counts.set(type, count);
  return counts;
}

/** Notes that produced no text, counted per type. */
export function countEmptyNotesByType(): Map<string, number> {
  const rows = getDb()
    .prepare(
      `SELECT path FROM notes
       WHERE NOT EXISTS (SELECT 1 FROM chunks c WHERE c.note_id = notes.id)`,
    )
    .all() as Array<{ path: string }>;
  const counts = new Map<string, number>();
  for (const { path } of rows) {
    const type = sourceLabel(path);
    counts.set(type, (counts.get(type) ?? 0) + 1);
  }
  return counts;
}

/** Extraction errors per type. */
export function countParseFailuresByType(): Map<string, number> {
  const rows = getDb()
    .prepare("SELECT path FROM index_failures WHERE path <> '' AND operation = 'index'")
    .all() as Array<{ path: string }>;
  const counts = new Map<string, number>();
  for (const { path } of rows) {
    const type = sourceLabel(path);
    counts.set(type, (counts.get(type) ?? 0) + 1);
  }
  return counts;
}

/**
 * Files that are in the index but produced no text. For Markdown that is an empty
 * note; for a PDF it means the extractor found nothing (scanned pages, broken file),
 * which is what an index panel must surface instead of silently counting as success.
 */
export function listEmptyNotes(limit = 200): EmptyNote[] {
  const rows = getDb()
    .prepare(
      `SELECT path FROM notes
       WHERE NOT EXISTS (SELECT 1 FROM chunks c WHERE c.note_id = notes.id)
       ORDER BY path LIMIT ?`,
    )
    .all(limit) as Array<{ path: string }>;
  return rows.map(({ path }) => ({ path, type: sourceLabel(path) }));
}

export function countEmptyNotes(): number {
  return getDb()
    .prepare(
      'SELECT count(*) FROM notes WHERE NOT EXISTS (SELECT 1 FROM chunks c WHERE c.note_id = notes.id)',
    )
    .pluck()
    .get() as number;
}

/** Extraction errors recorded by the indexer, newest first. */
export function listParseFailures(limit = 200): ParseFailure[] {
  const rows = getDb()
    .prepare(
      `SELECT path, code, message, attempts, last_failed_at FROM index_failures
       WHERE path <> '' AND operation = 'index'
       ORDER BY last_failed_at DESC, path LIMIT ?`,
    )
    .all(limit) as Array<Omit<ParseFailure, 'type'>>;
  return rows.map((row) => ({ ...row, type: sourceLabel(row.path) }));
}

export function countParseFailures(): number {
  return getDb()
    .prepare("SELECT count(*) FROM index_failures WHERE path <> '' AND operation = 'index'")
    .pluck()
    .get() as number;
}

/**
 * How many notes the index currently holds, i.e. whether the freshly spawned
 * watcher has committed its first batch yet. Callers outside storage use this
 * instead of opening the database themselves, and a connection that cannot be
 * opened yet (schema still migrating, watcher mid-write) simply counts as zero.
 */
export function countIndexedNotes(): number {
  try {
    return getDb().prepare('SELECT COUNT(*) AS c FROM notes').pluck().get() as number;
  } catch {
    return 0;
  }
}

export function countVaultFilesByType(paths: readonly string[]): Map<string, number> {
  const counts = new Map<string, number>();
  for (const path of paths) {
    const type = sourceLabel(path);
    counts.set(type, (counts.get(type) ?? 0) + 1);
  }
  return counts;
}

/**
 * Every indexable file on disk under the vault's real ignore rules (base patterns
 * and `.gitignore`), but regardless of `.bmd.db-settings.json`. Disabled types
 * still need a real count: the panel should say "PDF 87, turned off", not "PDF 0".
 */
export function scanVaultSources(vaultPath: string): string[] {
  const policy = createIgnorePolicy({ vaultPath });
  const found: string[] = [];
  const walk = (dir: string): void => {
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true, encoding: 'utf-8' });
    } catch {
      return;
    }
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      const rel = path.relative(vaultPath, full).replaceAll(path.sep, '/');
      if (entry.isDirectory()) {
        if (!policy.isIgnored(`${rel}/`)) walk(full);
      } else if (entry.isFile() && isIndexableSource(entry.name)) {
        if (!policy.isIgnored(rel)) found.push(rel);
      }
    }
  };
  walk(vaultPath);
  return found;
}
