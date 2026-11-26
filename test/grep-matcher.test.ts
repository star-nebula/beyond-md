import { expect, it } from 'vitest';
import {
  compileGrepPattern,
  formatGrepRanges,
  grepPaths,
  scanNoteContent,
} from '../src/search/grep.js';

const body = ['alpha', 'beta target', 'gamma', 'delta', 'target again', 'zeta'].join('\n');

it('reports line numbers and text for every hit', () => {
  const { matches } = scanNoteContent('a.md', body, compileGrepPattern('target'));
  expect(matches).toEqual([
    { path: 'a.md', line: 2, text: 'beta target' },
    { path: 'a.md', line: 5, text: 'target again' },
  ]);
});

it('returns empty results when nothing matches', () => {
  expect(scanNoteContent('a.md', body, compileGrepPattern('nothing'))).toEqual({
    matches: [],
    ranges: [],
  });
});

it('honours -i without changing an already-valid character class', () => {
  const source = 'TARGET';
  expect(scanNoteContent('a.md', source, compileGrepPattern('target'))).toEqual({
    matches: [],
    ranges: [],
  });
  const insensitive = compileGrepPattern('[a-z]+', true);
  expect(insensitive.test('ABC')).toBe(true);
  // A literal regex with flags would have thrown on `(?-i)`; -i just adds a flag.
  expect(() => compileGrepPattern('(?<name>x)')).not.toThrow();
});

it('throws on an invalid pattern', () => {
  expect(() => compileGrepPattern('([a-z')).toThrow();
});

it('windows a single hit with the requested context on each side', () => {
  const { ranges } = scanNoteContent('a.md', body, compileGrepPattern('beta'), {
    before: 1,
    after: 2,
  });
  expect(ranges).toEqual([
    { path: 'a.md', start: 1, lines: ['alpha', 'beta target', 'gamma', 'delta'], matchLines: [2] },
  ]);
});

it('clips context at the start and end of the body', () => {
  const { ranges } = scanNoteContent('a.md', body, compileGrepPattern('^alpha'), {
    before: 3,
    after: 1,
  });
  expect(ranges[0]).toEqual({
    path: 'a.md',
    start: 1,
    lines: ['alpha', 'beta target'],
    matchLines: [1],
  });
  const end = scanNoteContent('a.md', body, compileGrepPattern('zeta$'), { after: 3 }).ranges[0];
  expect(end).toEqual({ path: 'a.md', start: 6, lines: ['zeta'], matchLines: [6] });
});

it('merges overlapping windows into one range and keeps both match lines', () => {
  const { ranges } = scanNoteContent('a.md', body, compileGrepPattern('beta|gamma'), {
    after: 1,
  });
  expect(ranges).toEqual([
    { path: 'a.md', start: 2, lines: ['beta target', 'gamma', 'delta'], matchLines: [2, 3] },
  ]);
});

it('keeps distant windows separate', () => {
  const { ranges } = scanNoteContent('a.md', body, compileGrepPattern('alpha|zeta'));
  expect(ranges).toHaveLength(2);
});

it('stops scanning once the limit is reached', () => {
  const { matches } = scanNoteContent('a.md', body, compileGrepPattern('target'), { limit: 1 });
  expect(matches).toEqual([{ path: 'a.md', line: 2, text: 'beta target' }]);
});

it('renders ripgrep-style lines and separates ranges with --', () => {
  const { ranges } = scanNoteContent('a.md', body, compileGrepPattern('alpha|zeta'));
  expect(formatGrepRanges(ranges, false)).toEqual(['a.md:1: alpha', 'a.md:6: zeta']);
  const context = scanNoteContent('a.md', body, compileGrepPattern('alpha|zeta'), { after: 1 });
  expect(formatGrepRanges(context.ranges, true)).toEqual([
    'a.md:1: alpha',
    'a.md-2- beta target',
    '--',
    'a.md:6: zeta',
  ]);
});

it('deduplicates paths in first-hit order', () => {
  const { matches } = scanNoteContent('a.md', body, compileGrepPattern('a'));
  expect(grepPaths(matches)).toEqual(['a.md']);
});
