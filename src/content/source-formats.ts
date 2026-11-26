import path from 'node:path';

/**
 * The document sources bmd indexes in addition to Markdown. The extension is the
 * single decision point: `walkDir`, the watcher and `read` all ask this module,
 * so a format can never be accepted in one path and silently dropped in another.
 */
export type SourceKind =
  'pdf' | 'docx' | 'doc' | 'pptx' | 'xlsx' | 'html' | 'audio' | 'video' | 'txt' | 'ipynb' | 'xmind';

const EXTENSION_KINDS: Readonly<Record<string, SourceKind>> = {
  '.pdf': 'pdf',
  '.docx': 'docx',
  '.doc': 'doc',
  '.pptx': 'pptx',
  '.xlsx': 'xlsx',
  '.html': 'html',
  '.htm': 'html',
  '.txt': 'txt',
  '.ipynb': 'ipynb',
  '.xmind': 'xmind',
  '.mp3': 'audio',
  '.wav': 'audio',
  '.m4a': 'audio',
  '.flac': 'audio',
  '.ogg': 'audio',
  '.aac': 'audio',
  '.mp4': 'video',
  '.mov': 'video',
  '.webm': 'video',
  '.mkv': 'video',
  '.avi': 'video',
};

/** Extensions accepted by the indexer. `.md` stays on the native Markdown path. */
export const SOURCE_EXTENSIONS: readonly string[] = Object.keys(EXTENSION_KINDS);

/** Indexable types in display order: Markdown first, then every document kind. */
export const SOURCE_KINDS: readonly SourceKind[] = [
  'pdf',
  'docx',
  'doc',
  'pptx',
  'xlsx',
  'html',
  'txt',
  'ipynb',
  'xmind',
  'audio',
  'video',
];

/**
 * Extensions that belong to one user-facing type. `md` is accepted here too so a
 * caller can toggle Markdown without special-casing it.
 */
export function extensionsForType(type: string): string[] {
  const normalized = type.trim().toLowerCase();
  if (normalized === 'md') return ['.md'];
  return Object.keys(EXTENSION_KINDS).filter((ext) => EXTENSION_KINDS[ext] === normalized);
}

export function sourceExtension(filePath: string): string {
  return path.extname(filePath).toLowerCase();
}

export function sourceKindForPath(filePath: string): SourceKind | null {
  return EXTENSION_KINDS[sourceExtension(filePath)] ?? null;
}

export function isMarkdownPath(filePath: string): boolean {
  return filePath.toLowerCase().endsWith('.md');
}

/** True for formats handled by an extractor rather than the Markdown parser. */
export function isDocumentSource(filePath: string): boolean {
  return sourceKindForPath(filePath) !== null;
}

/** True for every path the indexer walks and watches. */
export function isIndexableSource(filePath: string): boolean {
  return isMarkdownPath(filePath) || isDocumentSource(filePath);
}

/**
 * Derive the note title from the source filename. Known extensions are removed
 * from the right until none remain, so `a.b.pdf` becomes `a.b`.
 */
export function documentTitle(filePath: string): string {
  let name = path.basename(filePath);
  for (;;) {
    const ext = sourceExtension(name);
    if (!EXTENSION_KINDS[ext]) break;
    name = name.slice(0, -ext.length);
  }
  return name;
}

/** Tags synthesised for non-Markdown sources: `pdf`, `source/Resources`. */
export function sourceTags(filePath: string): string[] {
  const kind = sourceKindForPath(filePath);
  if (kind === null) return [];
  const segments = filePath.replaceAll(path.sep, '/').split('/').filter(Boolean);
  // Vault-relative paths never start with a separator; the first segment is the
  // top-level folder unless the source lives at the vault root.
  const top = segments.length > 1 ? segments[0]! : '';
  const tags: string[] = [kind];
  if (top) tags.push(`source/${top}`);
  return tags;
}

/** Human/table label for a path. Markdown is reported as `md`. */
export function sourceLabel(filePath: string): string {
  if (isMarkdownPath(filePath)) return 'md';
  return sourceKindForPath(filePath) ?? 'file';
}
