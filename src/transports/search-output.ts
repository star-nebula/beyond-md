import Table from 'cli-table3';
import path from 'node:path';
import pc from 'picocolors';
import type { SearchResult } from '../search/searcher.js';
import {
  formatSnippetForTable,
  getSearchTableLayout,
  truncatePathMiddle,
  wrapPathForTable,
} from './cli-table-layout.js';
import type { EmitSearchOptions } from './search-emit.js';

/** Truncate text at a word boundary, appending '...' if cut. */
function truncateAtWord(text: string, maxLen: number): string {
  if (text.length <= maxLen) return text;
  const cut = text.slice(0, maxLen);
  const lastSpace = cut.lastIndexOf(' ');
  return (lastSpace > maxLen * 0.7 ? cut.slice(0, lastSpace) : cut) + '...';
}

/** Color-code a score value based on relevance thresholds. */
function colorScore(score: number): string {
  const s = score.toFixed(2);
  if (score >= 0.8) return pc.green(s);
  if (score >= 0.5) return pc.yellow(s);
  if (score >= 0.2) return s;
  return pc.blackBright(s);
}

/** Format tags and aliases into a single TAGS/ALIASES cell for --extended output. */
function formatMeta(r: { tags: string[]; aliases: string[] }): string {
  return [...r.tags.map((t) => `#${t}`), ...r.aliases].join('\n');
}

/** Build the related-mode depth table. */
function renderRelatedTable(results: SearchResult[], extended: boolean): string {
  const table = extended
    ? new Table({
        head: ['DEPTH', 'PATH', 'TAGS/ALIASES', 'SNIPPET'],
        colWidths: [7, 40, 20, 40],
        wordWrap: true,
        style: { head: [] },
      })
    : new Table({
        head: ['DEPTH', 'PATH', 'SNIPPET'],
        colWidths: [7, 45, 55],
        wordWrap: true,
        style: { head: [] },
      });
  for (const r of results) {
    const d = r.depth ?? 0;
    const depthStr = d === 0 ? ' 0 ●' : d > 0 ? `+${d}` : `${d}`;
    const context = r.snippet
      ? truncateAtWord(r.snippet.replace(/\t/g, ' ').replace(/ {2,}/g, ' '), 160)
      : r.title;
    if (extended) {
      table.push([depthStr, r.path, formatMeta(r), context]);
    } else {
      table.push([depthStr, r.path, context]);
    }
  }
  return table.toString();
}

/** Build the normal search results table. */
function renderSearchTable(
  results: SearchResult[],
  extended: boolean,
  filterOnlyMode: boolean,
  terminalColumns: number | undefined,
): string {
  const hasSnippets = results.some((r) => (r.snippet ?? '').trim().length > 0);
  const layout = getSearchTableLayout({
    extended,
    filterOnlyMode,
    hasSnippets,
    terminalColumns,
  });

  const heads = [];
  if (!filterOnlyMode) {
    heads.push('SCORE');
  }
  heads.push('PATH');
  if (extended) heads.push('SOURCE');

  if (extended && hasSnippets) heads.push('TAGS/ALIASES', 'SNIPPET');
  else if (extended) heads.push('TAGS/ALIASES');
  else if (hasSnippets) heads.push('SNIPPET');

  const table = new Table({
    head: heads,
    colWidths: layout.colWidths,
    wordWrap: true,
    style: { head: [] },
  });

  for (const r of results) {
    const row = [];
    if (!filterOnlyMode) row.push(colorScore(r.score));
    row.push(
      hasSnippets
        ? wrapPathForTable(r.path, layout.pathColumnWidth - 2)
        : truncatePathMiddle(r.path, layout.pathColumnWidth - 2),
    );
    if (extended) row.push(r.source);
    if (extended && hasSnippets) {
      row.push(
        formatMeta(r),
        formatSnippetForTable(r.snippet ?? '', (layout.snippetColumnWidth ?? 47) - 2),
      );
    } else if (extended) {
      row.push(formatMeta(r));
    } else if (hasSnippets) {
      row.push(formatSnippetForTable(r.snippet ?? '', (layout.snippetColumnWidth ?? 60) - 2));
    }
    table.push(row);
  }
  return table.toString();
}

/** JSON, --only-paths and --only-absolute-paths, with their exit codes. */
export function renderMachineResults(
  results: SearchResult[],
  opts: EmitSearchOptions,
  vaultPath: string,
): { text: string; exitCode: number } {
  const exitCode = results.length === 0 ? 1 : 0;
  if (opts.json) return { text: `${JSON.stringify(results, null, 2)}\n`, exitCode };
  if (opts.onlyPaths) return { text: results.map((r) => `${r.path}\n`).join(''), exitCode };
  return {
    text: results.map((r) => `${path.join(vaultPath, r.path)}\n`).join(''),
    exitCode,
  };
}

/**
 * The table, the empty-result notice, or a machine format — the exact output
 * contract the CLI has always had. Returns the stdout text and its exit code.
 */
export function renderStandardSearchResults(
  results: SearchResult[],
  opts: EmitSearchOptions,
  isFilterOnlyMode: boolean,
  vaultPath: string,
  terminalColumns: number | undefined,
): { text: string; exitCode: number } {
  if (opts.json || opts.onlyPaths || opts.onlyAbsolutePaths) {
    return renderMachineResults(results, opts, vaultPath);
  }
  if (results.length === 0) {
    return { text: 'No results found.\n', exitCode: 1 };
  }
  const table = opts.related
    ? renderRelatedTable(results, opts.extended ?? false)
    : renderSearchTable(results, opts.extended ?? false, isFilterOnlyMode, terminalColumns);
  return { text: `${table}\n`, exitCode: 0 };
}
