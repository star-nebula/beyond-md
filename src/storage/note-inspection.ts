import { getDb } from './db.js';

/** One indexed body, as stored in `notes.content`. */
export interface IndexedContent {
  path: string;
  content: string;
}

/**
 * Stream stored bodies in path order. `iterate()` keeps the whole corpus out of
 * memory: callers see one row at a time and may stop early. Notes without a body
 * (the handful that index to an empty extraction) are skipped here so no caller
 * has to re-check.
 */
export function* iterateIndexedContents(): Generator<IndexedContent> {
  const rows = getDb()
    .prepare(
      "SELECT path, content FROM notes WHERE content IS NOT NULL AND content <> '' ORDER BY path",
    )
    .iterate() as IterableIterator<IndexedContent>;
  yield* rows;
}

/** Every path known to the index, including notes that stored no body. */
export function listIndexedPaths(): string[] {
  const rows = getDb().prepare('SELECT path FROM notes ORDER BY path').all() as Array<{
    path: string;
  }>;
  return rows.map((row) => row.path);
}
