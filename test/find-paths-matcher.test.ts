import { expect, it } from 'vitest';
import {
  compilePathPattern,
  compilePathPatterns,
  findPathMatches,
  isUnderPrefix,
} from '../src/search/find-paths.js';

const indexed = [
  'Rules/记忆.md',
  'Rules/笔记规范.md',
  'Memory/facts/projects/knowledge-vault/state.md',
  'Memory/facts/projects/beyond-md/state.md',
  'Memory/facts/identity.md',
  'Wiki/concepts/缓存/http-缓存.md',
  'root.md',
  'Archive/x/My Notes/readme.md',
];

it('treats a bare pattern as a case-insensitive substring match', () => {
  expect(findPathMatches(indexed, [compilePathPattern('rules')])).toEqual(['Rules']);
  expect(findPathMatches(indexed, [compilePathPattern('KNOWLEDGE-VAULT')])).toEqual([
    'Memory/facts/projects/knowledge-vault',
  ]);
  expect(findPathMatches(indexed, [compilePathPattern('notes')])).toEqual(['Archive/x/My Notes']);
});

it('anchors an explicit glob and keeps a wildcard inside one segment', () => {
  expect(findPathMatches(indexed, [compilePathPattern('Rules/*')])).toEqual([]);
  expect(findPathMatches(indexed, [compilePathPattern('*les')])).toEqual(['Rules']);
  expect(findPathMatches(indexed, [compilePathPattern('Memory/facts/*')])).toEqual([
    'Memory/facts/projects',
  ]);
});

it('treats regex metacharacters as literals', () => {
  expect(findPathMatches(indexed, [compilePathPattern('My Notes')])).toEqual([
    'Archive/x/My Notes',
  ]);
  expect(findPathMatches(['a/b.c/d.md', 'a/bx/d.md'], [compilePathPattern('b.c')])).toEqual([
    'a/b.c',
  ]);
});

it('sorts shallowest first, then by name', () => {
  const matches = findPathMatches(indexed, [compilePathPattern('*')]);
  expect(matches.slice(0, 4)).toEqual(['Archive', 'Memory', 'Rules', 'Wiki']);
  const depths = [...new Set(matches.map((match) => match.split('/').length))];
  expect(depths).toEqual([...depths].sort((left, right) => left - right));
  const sameLevel = matches.filter((match) => match.split('/').length === 2);
  expect(sameLevel).toEqual(['Wiki/concepts', 'Memory/facts', 'Archive/x']);
});

it('only offers file candidates when --files is set', () => {
  const pattern = [compilePathPattern('state')];
  expect(findPathMatches(indexed, pattern)).toEqual([]);
  expect(findPathMatches(indexed, pattern, { files: true })).toEqual([
    'Memory/facts/projects/beyond-md/state.md',
    'Memory/facts/projects/knowledge-vault/state.md',
  ]);
});

it('derives candidates only from indexed paths, never from the disk', () => {
  expect(findPathMatches([], [compilePathPattern('anything')])).toEqual([]);
});

it('splits comma-separated globs and rejects an empty list', () => {
  expect(compilePathPatterns('Rules, Memory/*')).toHaveLength(2);
  expect(() => compilePathPatterns(' , ')).toThrow(/needs at least one glob/);
});

it('rejects an empty single pattern', () => {
  expect(() => compilePathPattern('  ')).toThrow(/empty/);
});

it('matches a prefix only at a path boundary', () => {
  expect(isUnderPrefix('Rules/a.md', ['Rules'])).toBe(true);
  expect(isUnderPrefix('Rules/a.md', ['Rules/'])).toBe(true);
  expect(isUnderPrefix('Rules/a.md', ['./Rules'])).toBe(true);
  expect(isUnderPrefix('RulesX/a.md', ['Rules'])).toBe(false);
  expect(isUnderPrefix('Memory/facts/x.md', ['Memory/facts/projects/knowledge-vault'])).toBe(false);
  expect(isUnderPrefix('anything.md', [''])).toBe(true);
});
