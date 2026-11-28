import { isIndexableSource, isMarkdownPath, sourceKindForPath } from '../content/source-formats.js';
import { config } from '../runtime/config.js';

/** The type name a path belongs to, using `md` for Markdown like the index does. */
export function pathType(filePath: string): string {
  if (isMarkdownPath(filePath)) return 'md';
  return sourceKindForPath(filePath) ?? 'other';
}

/** True when the user turned this type off in `.bmd.db-settings.json`. */
export function isTypeDisabled(filePath: string): boolean {
  const disabled = config.disabledTypes;
  if (disabled.length === 0) return false;
  return disabled.includes(pathType(filePath));
}

/**
 * Single gate for "should this file enter the index". Both the initial scan and
 * the watcher go through here, so a disabled type stops being indexed and its
 * existing notes fall out on the next reindex's stale-note cleanup.
 */
export function shouldIndexFile(filePath: string): boolean {
  return isIndexableSource(filePath) && !isTypeDisabled(filePath);
}
