import { expect, it } from 'vitest';
import {
  buildOutline,
  formatOutline,
  headingOutline,
  outlineShapeForPath,
  transcriptOutline,
} from '../src/search/outline.js';

const markdown = [
  '# Top',
  'intro',
  '## Child A',
  'text',
  '### Grandchild',
  'deep',
  '## Child B',
  'tail',
  '#### Orphan',
  'end',
].join('\n');

it('nests section ranges until the next heading of the same or higher level', () => {
  expect(headingOutline(markdown)).toEqual([
    { level: 1, title: 'Top', line: 1, endLine: 10 },
    { level: 2, title: 'Child A', line: 3, endLine: 6 },
    { level: 3, title: 'Grandchild', line: 5, endLine: 6 },
    { level: 2, title: 'Child B', line: 7, endLine: 10 },
    { level: 4, title: 'Orphan', line: 9, endLine: 10 },
  ]);
});

it('closes a section before the heading that ends it', () => {
  const entries = headingOutline('# A\nbody\n# B\nbody');
  expect(entries).toEqual([
    { level: 1, title: 'A', line: 1, endLine: 2 },
    { level: 1, title: 'B', line: 3, endLine: 4 },
  ]);
});

it('ignores closing hashes and requires a space after the marker', () => {
  expect(headingOutline('## Real title ##\n#nope\n####### toodeep')).toEqual([
    { level: 2, title: 'Real title', line: 1, endLine: 3 },
  ]);
});

it('returns nothing for a body without headings', () => {
  expect(headingOutline('plain text\n\nmore text')).toEqual([]);
});

it('reads transcript segments, skipping blanks and trimming long lines', () => {
  const long = 'x'.repeat(120);
  const content = ['[00:00] first', '', '[01:23]   ', '[01:04] ' + long, 'not a segment'].join(
    '\n',
  );
  expect(transcriptOutline(content)).toEqual([
    { level: 0, title: 'first', time: '00:00' },
    { level: 0, title: 'x'.repeat(60), time: '01:04' },
  ]);
});

it('accepts hour-long timestamps', () => {
  expect(transcriptOutline('[1:02:03] late')).toEqual([
    { level: 0, title: 'late', time: '1:02:03' },
  ]);
});

it('picks the timeline shape only for audio and video paths', () => {
  expect(outlineShapeForPath('a/clip.mp4')).toBe('timeline');
  expect(outlineShapeForPath('a/clip.mp3')).toBe('timeline');
  expect(outlineShapeForPath('a/book.pdf')).toBe('headings');
  expect(outlineShapeForPath('a/note.md')).toBe('headings');
  expect(outlineShapeForPath('a/sheet.xlsx')).toBe('headings');
});

it('reports the kind label and honours the entry limit', () => {
  expect(buildOutline('notes/a.md', markdown).kind).toBe('md');
  expect(buildOutline('assets/a.pdf', markdown).kind).toBe('pdf');
  expect(buildOutline('notes/a.md', markdown, 2).entries).toHaveLength(2);
  expect(buildOutline('notes/a.md', markdown, 0).entries).toHaveLength(5);
});

it('renders headings and transcript entries differently', () => {
  expect(formatOutline(buildOutline('a.md', '# A\nbody'))).toEqual(['1  A  L1-L2']);
  expect(formatOutline(buildOutline('a.mp3', '[00:10] hello'))).toEqual(['00:10  hello']);
});
