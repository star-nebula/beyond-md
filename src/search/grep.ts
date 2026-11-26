import { iterateIndexedContents } from '../storage/note-inspection.js';
import { isUnderPrefix } from './find-paths.js';

/** One matching line in one note. */
export interface GrepMatch {
  path: string;
  /** 1-based line number within the stored body. */
  line: number;
  text: string;
}

/** A contiguous run of output lines, matches and context merged the way ripgrep does. */
export interface GrepRange {
  path: string;
  /** 1-based line number of `lines[0]`. */
  start: number;
  lines: string[];
  /** 1-based line numbers inside this range that are actual matches. */
  matchLines: number[];
}

export interface GrepOptions {
  ignoreCase?: boolean;
  before?: number;
  after?: number;
  /** Total hits to keep; 0 or undefined means no limit. */
  limit?: number;
  /** Vault-relative prefixes; an empty list searches the whole index. */
  prefixes?: readonly string[];
}

export function compileGrepPattern(source: string, ignoreCase = false): RegExp {
  return new RegExp(source, ignoreCase ? 'i' : '');
}

function bodyLines(content: string): string[] {
  const lines = content.split('\n');
  if (lines.length > 1 && lines[lines.length - 1] === '') lines.pop();
  return lines;
}

/** Overlapping and adjacent hit windows collapse into one range. */
function mergeRanges(lines: string[], hits: readonly number[], before: number, after: number) {
  const ranges: Array<{ from: number; to: number; hits: number[] }> = [];
  for (const hit of hits) {
    const from = Math.max(0, hit - before);
    const to = Math.min(lines.length - 1, hit + after);
    const last = ranges[ranges.length - 1];
    if (last && from <= last.to + 1) {
      last.to = Math.max(last.to, to);
      last.hits.push(hit);
      continue;
    }
    ranges.push({ from, to, hits: [hit] });
  }
  return ranges.map((range) => ({
    start: range.from + 1,
    lines: lines.slice(range.from, range.to + 1),
    matchLines: range.hits.map((hit) => hit + 1),
  }));
}

export interface GrepWindow {
  before?: number;
  after?: number;
  /** Hits to keep from this note; 0 or undefined means no limit. */
  limit?: number;
}

/** Scan one stored body. Kept separate from the index walk so it can be exercised alone. */
export function scanNoteContent(
  notePath: string,
  content: string,
  pattern: RegExp,
  window: GrepWindow = {},
): { matches: GrepMatch[]; ranges: GrepRange[] } {
  const limit = window.limit ?? 0;
  const lines = bodyLines(content);
  const hits: number[] = [];
  const matches: GrepMatch[] = [];
  for (const [index, text] of lines.entries()) {
    if (!pattern.test(text)) continue;
    hits.push(index);
    matches.push({ path: notePath, line: index + 1, text });
    if (limit > 0 && matches.length >= limit) break;
  }
  if (hits.length === 0) return { matches, ranges: [] };
  const ranges = mergeRanges(lines, hits, window.before ?? 0, window.after ?? 0).map((range) => ({
    path: notePath,
    ...range,
  }));
  return { matches, ranges };
}

/**
 * Scan every indexed body. `iterateIndexedContents` yields one row at a time, so
 * the corpus never has to fit in memory; `limit` stops the walk as soon as enough
 * hits exist rather than filtering a completed list.
 */
export function grepIndex(
  pattern: RegExp,
  options: GrepOptions = {},
): { matches: GrepMatch[]; ranges: GrepRange[] } {
  const limit = options.limit ?? 0;
  const prefixes = options.prefixes ?? [];
  const matches: GrepMatch[] = [];
  const ranges: GrepRange[] = [];

  for (const note of iterateIndexedContents()) {
    if (limit > 0 && matches.length >= limit) break;
    if (prefixes.length > 0 && !isUnderPrefix(note.path, prefixes)) continue;

    const scanned = scanNoteContent(note.path, note.content, pattern, {
      before: options.before,
      after: options.after,
      limit: limit > 0 ? limit - matches.length : 0,
    });
    matches.push(...scanned.matches);
    ranges.push(...scanned.ranges);
  }

  return { matches, ranges };
}

/** Hits with their path, for `--only-paths`; one entry per note, scan order. */
export function grepPaths(matches: readonly GrepMatch[]): string[] {
  const seen = new Set<string>();
  const paths: string[] = [];
  for (const match of matches) {
    if (seen.has(match.path)) continue;
    seen.add(match.path);
    paths.push(match.path);
  }
  return paths;
}

/**
 * ripgrep's convention: `path:line: text` for a hit, `path-line- text` for context,
 * and `--` between ranges that are not contiguous in the output.
 */
export function formatGrepRanges(ranges: readonly GrepRange[], withContext: boolean): string[] {
  if (!withContext) {
    return ranges.flatMap((range) =>
      range.matchLines.map((line) => `${range.path}:${line}: ${range.lines[line - range.start]!}`),
    );
  }
  const output: string[] = [];
  ranges.forEach((range, index) => {
    if (index > 0) output.push('--');
    range.lines.forEach((text, offset) => {
      const line = range.start + offset;
      const separator = range.matchLines.includes(line) ? ':' : '-';
      output.push(`${range.path}${separator}${line}${separator} ${text}`);
    });
  });
  return output;
}
