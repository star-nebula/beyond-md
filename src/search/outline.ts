import { sourceKindForPath, sourceLabel } from '../content/source-formats.js';

/** One structural entry: a heading with its section range, or a transcript segment. */
export interface OutlineEntry {
  /** Heading depth (1-6). Transcript segments carry level 0: they have no hierarchy. */
  level: number;
  title: string;
  /** 1-based start line in the stored body (headings). */
  line?: number;
  /** Last line of the section that belongs to this heading (headings only). */
  endLine?: number;
  /** `mm:ss` marker of a transcript segment. */
  time?: string;
}

export interface Outline {
  path: string;
  /** Format label of the stored body: md, pdf, docx, audio, ... */
  kind: string;
  entries: OutlineEntry[];
}

export type OutlineShape = 'headings' | 'timeline';

/** Audio/video bodies are `[mm:ss] text` lines; every other format stores text with ATX headings. */
export function outlineShapeForPath(notePath: string): OutlineShape {
  const kind = sourceKindForPath(notePath);
  return kind === 'audio' || kind === 'video' ? 'timeline' : 'headings';
}

const ATX_HEADING = /^(#{1,6})[ \t](.*)$/;
const TRANSCRIPT_LINE = /^\[(\d{1,2}:\d{2}(?::\d{2})?)\](.*)$/;

/** A heading with its depth and 1-based line, before section ends are resolved. */
interface Heading {
  level: number;
  title: string;
  line: number;
}

/** Drop Markdown's optional closing run of `#`, then surrounding whitespace. */
function headingTitle(raw: string): string {
  const isSpace = (character: string | undefined): boolean =>
    character === ' ' || character === '\t';
  let end = raw.length;
  while (end > 0 && isSpace(raw[end - 1])) end--;
  let hashes = end;
  while (hashes > 0 && raw[hashes - 1] === '#') hashes--;
  // A closing sequence must be preceded by whitespace; `C#` keeps its hash.
  if (hashes < end && isSpace(raw[hashes - 1])) {
    end = hashes;
    while (end > 0 && isSpace(raw[end - 1])) end--;
  }
  return raw.slice(0, end).trim();
}

function splitLines(content: string): string[] {
  // A trailing newline terminates the last line rather than opening an empty one.
  const lines = content.split('\n');
  if (lines.length > 1 && lines[lines.length - 1] === '') lines.pop();
  return lines;
}

/**
 * ATX headings with their section extents. A section runs until the next heading
 * of the same or higher level, so a parent's range covers its subsections — the
 * same containment an outline reader expects, without re-parsing the document.
 */
export function headingOutline(content: string): OutlineEntry[] {
  const lines = splitLines(content);
  const headings: Heading[] = [];
  for (const [index, text] of lines.entries()) {
    const match = ATX_HEADING.exec(text);
    if (!match) continue;
    headings.push({ level: match[1]!.length, title: headingTitle(match[2]!), line: index + 1 });
  }
  if (headings.length === 0) return [];

  const ends = headings.map(() => lines.length);
  const open: number[] = [];
  for (const [index, heading] of headings.entries()) {
    while (open.length > 0 && headings[open[open.length - 1]!]!.level >= heading.level) {
      ends[open.pop()!] = heading.line - 1;
    }
    open.push(index);
  }

  return headings.map((heading, index) => ({
    level: heading.level,
    title: heading.title,
    line: heading.line,
    endLine: ends[index]!,
  }));
}

const TRANSCRIPT_TITLE_LENGTH = 60;

/** `[mm:ss] text` segments, skipping blank lines and text-free markers. */
export function transcriptOutline(content: string): OutlineEntry[] {
  const entries: OutlineEntry[] = [];
  for (const text of splitLines(content)) {
    const match = TRANSCRIPT_LINE.exec(text);
    if (!match) continue;
    const body = match[2]!.trim();
    if (body === '') continue;
    entries.push({
      level: 0,
      title: body.length > TRANSCRIPT_TITLE_LENGTH ? body.slice(0, TRANSCRIPT_TITLE_LENGTH) : body,
      time: match[1]!,
    });
  }
  return entries;
}

/** Build the outline of one stored body; `limit` (when > 0) caps the entry count. */
export function buildOutline(notePath: string, content: string, limit = 0): Outline {
  const entries =
    outlineShapeForPath(notePath) === 'timeline'
      ? transcriptOutline(content)
      : headingOutline(content);
  return {
    path: notePath,
    kind: sourceLabel(notePath),
    entries: limit > 0 ? entries.slice(0, limit) : entries,
  };
}

/** Human-readable one-line-per-entry rendering. */
export function formatOutline(outline: Outline): string[] {
  return outline.entries.map((entry) =>
    entry.time !== undefined
      ? `${entry.time}  ${entry.title}`
      : `${entry.level}  ${entry.title}  L${entry.line}-L${entry.endLine}`,
  );
}
