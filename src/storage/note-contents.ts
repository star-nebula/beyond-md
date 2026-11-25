import { getDb } from './db.js';

/** Raw stored bodies for corpus-level phrase checks. */
export function allNoteContents(): Array<string | null> {
  const rows = getDb().prepare('SELECT content FROM notes').all() as Array<{
    content: string | null;
  }>;
  return rows.map((row) => row.content);
}

/** Stored bodies for a bounded set of paths, keyed by note path. */
export function noteContentsByPath(paths: readonly string[]): Map<string, string | null> {
  const read = getDb().prepare('SELECT content FROM notes WHERE path=?');
  const contents = new Map<string, string | null>();
  for (const notePath of paths) {
    const row = read.get(notePath) as { content: string | null } | undefined;
    contents.set(notePath, row?.content ?? null);
  }
  return contents;
}
