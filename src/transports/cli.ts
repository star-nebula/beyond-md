import Table from 'cli-table3';
import { Command } from 'commander';
import { exec } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import pc from 'picocolors';
import { readCachedDocumentText } from '../content/document-source.js';
import { isDocumentSource } from '../content/source-formats.js';
import { parseCliIntegerOption, parseCliNumberOption } from '../contracts/boundary-validation.js';
import { getChunkPolicyStatus, getIndexContextLength } from '../indexing/chunk-policy.js';
import { createIndexService, openIndexDatabase } from '../indexing/index-service.js';
import { formatDuration, renderProgressLine } from '../indexing/indexer.js';
import { activeModelName, primeEmbeddingDim } from '../inference/embedder.js';
import { MAX_CPU_THREADS, saveCpuThreads } from '../inference/inference-settings.js';
import { enableModelDownloadProgress } from '../inference/model-download-progress.js';
import { config } from '../runtime/config.js';
import { readVaultSettings, writeVaultSettings } from '../runtime/vault-settings.js';
import { SOURCE_KINDS, extensionsForType } from '../content/source-formats.js';
import { compilePathPatterns, findPathMatches } from '../search/find-paths.js';
import { compileGrepPattern, formatGrepRanges, grepIndex, grepPaths } from '../search/grep.js';
import { buildOutline, formatOutline } from '../search/outline.js';
import {
  heartbeatWatcher,
  readWatcherStatus,
  registerWatcher,
  startDetachedWatcher,
  stopWatcher,
  unregisterWatcher,
} from '../runtime/watcher-state.js';
import { probeCorpus } from '../search/probe.js';
import { isAmbiguousNotePathError, readNotes, search } from '../search/searcher.js';
import {
  applyDbConfigDefaults,
  closeDb,
  getFailedChunks,
  getNoteByPath,
  getNotesNeedingRepair,
  getStats,
  getStoredEmbeddingDim,
  getStoredModel,
  resolveNotePath,
} from '../storage/db.js';
import { noteContentsByPath } from '../storage/note-contents.js';
import {
  countEmptyNotes,
  countEmptyNotesByType,
  countIndexedByType,
  countParseFailures,
  countParseFailuresByType,
  countVaultFilesByType,
  listEmptyNotes,
  listParseFailures,
  scanVaultSources,
} from '../storage/index-report.js';
import { listIndexedPaths } from '../storage/note-inspection.js';
import { projectContext, projectIndex } from '../vault/projects.js';
import {
  checkSingleFileRead,
  isDeniedPath,
  isExplicitOnlyPath,
  TEXT_SUFFIXES,
} from '../vault/read-policy.js';
import { discoverConfig } from '../vault/vault-config.js';
import {
  formatSnippetForTable,
  getSearchTableLayout,
  truncatePathMiddle,
  wrapPathForTable,
} from './cli-table-layout.js';
import { buildStatusPayload } from './status-payload.js';

const execAsync = promisify(exec);

/**
 * Read the package version from the nearest package.json above this module.
 * The depth differs between the compiled layout (dist/src/) and running the
 * sources directly (src/), so the file is located rather than assumed.
 */
function readPackageVersion(): string {
  let dir = path.dirname(fileURLToPath(import.meta.url));
  while (true) {
    const candidate = path.join(dir, 'package.json');
    if (existsSync(candidate)) {
      return (JSON.parse(readFileSync(candidate, 'utf-8')) as { version: string }).version;
    }
    const parent = path.dirname(dir);
    if (parent === dir) throw new Error('Could not locate package.json for the CLI version');
    dir = parent;
  }
}

const version = readPackageVersion();

function failCliValidation(err: unknown, code = 1): never {
  console.error('Error:', err instanceof Error ? err.message : String(err));
  process.exit(code);
}

function failAmbiguousPath(err: unknown): boolean {
  if (!isAmbiguousNotePathError(err)) return false;
  console.error(`Found ${err.candidates.length} matches:`);
  err.candidates.forEach((candidate, index) => {
    console.error(`  ${index + 1}. ${candidate}`);
  });
  console.error('Use full path to disambiguate');
  process.exit(2);
}

/** Truncate text at a word boundary, appending '...' if cut */
function truncateAtWord(text: string, maxLen: number): string {
  if (text.length <= maxLen) return text;
  const cut = text.slice(0, maxLen);
  const lastSpace = cut.lastIndexOf(' ');
  return (lastSpace > maxLen * 0.7 ? cut.slice(0, lastSpace) : cut) + '...';
}

async function openInObsidian(vaultPath: string, notePaths: string[]): Promise<void> {
  const vaultName = path.basename(vaultPath);
  const obsidianPath =
    process.platform === 'darwin'
      ? '/Applications/Obsidian.app/Contents/MacOS/obsidian'
      : 'obsidian';

  for (const notePath of notePaths) {
    if (!notePath) continue;
    const normalizedPath = notePath.normalize('NFC');
    const escapedPath = normalizedPath.replace(/"/g, '\\"');
    const cmd = `"${obsidianPath}" open "vault=${vaultName}" "path=${escapedPath}" newtab`;

    try {
      await execAsync(cmd);
    } catch (err) {
      console.error(
        `Failed to open ${notePath}:`,
        err instanceof Error ? err.message : String(err),
      );
    }
  }
}

interface SearchOpts {
  path?: string;
  mode?: 'hybrid' | 'semantic' | 'fulltext' | 'title';
  scope: string[];
  folder: string[];
  limit?: string;
  threshold: string;
  tag: string[];
  frontmatter: string[];
  prop: string[];
  related?: boolean;
  depth: string;
  direction?: 'outgoing' | 'backlinks' | 'both';
  linkType?: 'wiki' | 'markdown' | 'all';
  snippetLength?: string;
  json?: boolean;
  open?: boolean;
  extended?: boolean;
  onlyPaths?: boolean;
  onlyAbsolutePaths?: boolean;
  rerank?: boolean;
  anchors?: boolean;
  probe?: boolean;
  brief?: boolean;
  type?: string;
  category?: string;
}

interface ReindexOpts {
  force?: boolean;
  errors?: boolean;
  threads?: string;
}

/**
 * Re-embeds only the notes that hold rejected chunks. A chunk keeps its `failed`
 * status until the note itself changes, so after a provider outage or a bad key
 * the gaps would otherwise stay in the index indefinitely.
 */
async function reindexFailedNotes(): Promise<void> {
  await init();
  const paths = getNotesNeedingRepair();

  if (paths.length === 0) {
    process.stderr.write('Nothing to repair.\n');
    return;
  }

  const noun = paths.length === 1 ? 'note' : 'notes';
  process.stderr.write(`Repairing ${String(paths.length)} ${noun} with indexing errors...\n`);

  const isTTY = process.stderr.isTTY === true;
  const startTime = Date.now();
  const result = await cliIndexer.reindexFiles(paths, (processed, total) => {
    if (isTTY) process.stderr.write(`\r\x1b[2K${renderProgressLine(processed, total, '')}`);
    else
      process.stderr.write(`${processed}/${total} (${Math.round((processed / total) * 100)}%)\n`);
  });
  const failures = result.errors;
  if (isTTY) process.stderr.write('\n');

  const remaining = getNotesNeedingRepair();
  const repaired = paths.length - remaining.length;
  if (remaining.length > 0 || failures.length > 0) process.exitCode = 1;
  const elapsed = formatDuration((Date.now() - startTime) / 1000);
  const summary = [`${String(repaired)} repaired`, `${String(remaining.length)} still failing`];
  if (failures.length > 0) {
    summary.push(`${String(failures.length)} error${failures.length > 1 ? 's' : ''}`);
  }
  process.stderr.write(`Done in ${elapsed} — ${summary.join(', ')}\n`);

  for (const failure of failures) {
    process.stderr.write(`  ${failure.path}: ${failure.error}\n`);
  }
  // A note can index cleanly and still hold a rejected chunk, so the two lists differ.
  for (const relPath of remaining) {
    if (!failures.some((failure) => failure.path === relPath)) {
      process.stderr.write(`  ${relPath}: still rejected by the embedding provider\n`);
    }
  }
}

const cliIndexer = createIndexService();
async function init(): Promise<void> {
  await openIndexDatabase();
  applyDbConfigDefaults();
  const modelName = currentModelName();
  const stored = getStoredModel();
  if (stored && stored !== modelName)
    process.stderr.write(
      `[warn] Embedding model mismatch: DB has "${stored}", current env has "${modelName}". Restore the recorded model or use full reindex --force.\n`,
    );
  const dimension = getStoredEmbeddingDim();
  if (dimension !== null) primeEmbeddingDim(dimension);
}
let previousChunkNotice: string | undefined;
function reportChunkPolicyNotice(contextLength: number): void {
  const { notice } = getChunkPolicyStatus(contextLength);
  if (notice && notice !== previousChunkNotice) process.stderr.write(`${notice}\n`);
  previousChunkNotice = notice;
}
function currentModelName(): string {
  return activeModelName();
}

/** Color-code a score value based on relevance thresholds. */
function colorScore(score: number): string {
  const s = score.toFixed(2);
  if (score >= 0.8) return pc.green(s);
  if (score >= 0.5) return pc.yellow(s);
  if (score >= 0.2) return s;
  return pc.blackBright(s);
}

/**
 * --type / --category map onto indexed frontmatter, mirroring vault_read knowledge.
 *
 * Both are pushed into the retrieval predicate as `field:value` filters: `--type` is
 * a whole-value match, `--category` a substring one. Filtering AFTER retrieval is what
 * made a narrow filter return nothing at the default limit — the pool had already been
 * truncated before the filter ever ran.
 */
function frontmatterFiltersFor(opts: SearchOpts): {
  frontmatter: string[] | undefined;
  frontmatterContains: string[] | undefined;
} {
  const frontmatter = [...opts.frontmatter, ...opts.prop];
  if (opts.type !== undefined) frontmatter.push(`type:${opts.type}`);
  const frontmatterContains =
    opts.category !== undefined ? [`category:${opts.category}`] : undefined;
  return {
    frontmatter: frontmatter.length > 0 ? frontmatter : undefined,
    frontmatterContains,
  };
}

/** Format tags and aliases into a single TAGS/ALIASES cell for --extended output. */
function formatMeta(r: { tags: string[]; aliases: string[] }): string {
  return [...r.tags.map((t) => `#${t}`), ...r.aliases].join('\n');
}

/** Build and print the related-mode depth table. */
function printRelatedTable(
  results: Awaited<ReturnType<typeof import('../search/searcher.js').search>>,
  extended: boolean,
): void {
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
  console.log(table.toString());
}

/** Build and print the normal search results table. */
function printSearchTable(
  results: Awaited<ReturnType<typeof import('../search/searcher.js').search>>,
  extended: boolean,
  filterOnlyMode: boolean,
): void {
  const hasSnippets = results.some((r) => (r.snippet ?? '').trim().length > 0);
  const layout = getSearchTableLayout({
    extended,
    filterOnlyMode,
    hasSnippets,
    terminalColumns: process.stdout.columns,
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
  console.log(table.toString());
}

/**
 * Name the CLI was invoked as, so help and usage match the binary the user typed.
 * Falls back to the canonical name for anything else (`tsx src/cli.ts`, custom symlinks).
 */
const program = new Command()
  .name('bmd')
  .description('Hybrid search over a vault of Markdown and documents (beyondmd)')
  .version(version)
  .option('--db <path>', 'Path to .bmd.db (auto-discovered from CWD by default)');

// eslint-disable-next-line @typescript-eslint/require-await
program.hook('preAction', async (_thisCommand, actionCommand) => {
  const opts = program.opts<{ db?: string }>();
  discoverConfig(opts.db);
  const output = actionCommand.opts<{
    json?: boolean;
    onlyPaths?: boolean;
    onlyAbsolutePaths?: boolean;
  }>();
  const interactiveCommand =
    actionCommand.name() === 'search' ||
    (actionCommand.name() === 'reindex' && actionCommand.args.length === 0);
  if (interactiveCommand && !output.json && !output.onlyPaths && !output.onlyAbsolutePaths) {
    enableModelDownloadProgress();
  }
});

program
  .command('search [queries...]', { isDefault: true })
  .description('Search the vault (default command). Pass multiple queries for fan-out search.')
  .option(
    '--mode <mode>',
    'Search mode: hybrid|semantic|fulltext|title (applies to text search only)',
    'hybrid',
  )
  .option(
    '--path <path>',
    'Note path for semantic similarity search; with --related, traverses links/backlinks',
  )
  .option(
    '--scope <scope>',
    'Limit to subfolder(s). Repeatable; prefix with "-" to exclude',
    (v: string, a: string[]) => [...a, v],
    [] as string[],
  )
  .option(
    '--folder <folder>',
    'Short for --scope',
    (v: string, a: string[]) => [...a, v],
    [] as string[],
  )
  .option(
    '--limit <n>',
    'Maximum results for search/filter modes; 0 means no limit; --related uses --depth',
  )
  .option('--threshold <n>', 'Minimum score threshold 0..1 for search/path modes', '0')
  .option(
    '--tag <tag>',
    'Filter by tag. Repeatable; prefix with "-" to exclude',
    (v: string, a: string[]) => [...a, v],
    [] as string[],
  )
  .option(
    '--frontmatter <filter>',
    'Filter by frontmatter field (e.g., status:todo). Repeatable; prefix with "-" to exclude',
    (v: string, a: string[]) => [...a, v],
    [] as string[],
  )
  .option(
    '--prop <filter>',
    'Short for --frontmatter',
    (v: string, a: string[]) => [...a, v],
    [] as string[],
  )
  .option('--related', 'Graph traversal: show notes linked to/from this note (path input only)')
  .option('--depth <n>', 'Traversal depth for --related mode', '1')
  .option(
    '--direction <direction>',
    'Direction for --related: outgoing|backlinks|both (default: both)',
  )
  .option('--link-type <type>', 'Graph type for --related: wiki|markdown|all (default: wiki)')
  .option('--snippet-length <n>', 'Max snippet length in characters (default: 300)')
  .option('--json', 'Output as JSON')
  .option('--only-paths', 'Output note paths one per line (for use in pipes)')
  .option(
    '--only-absolute-paths',
    'Output absolute filesystem paths one per line (vault-relative paths prefixed with vault root; useful for Cmd+click in terminal emulators)',
  )
  .option('--open', 'Open results in Obsidian')
  .option('--extended', 'Show tags and aliases column in output table')
  .option(
    '--rerank',
    'Enable cross-encoder re-ranking (downloads ~570MB model on first use, hybrid mode only)',
  )
  .option(
    '--anchors',
    'Include previewAnchors (headingPath, matchText, charStart/charEnd) in JSON output',
  )
  .option(
    '--probe',
    'Report whether the original query string appears anywhere in the vault (phrase_notes / corpus_notes)',
  )
  .option('--brief', 'With --probe, omit the phrase-presence judgement and return only the hits')
  .option('--type <type>', 'Filter results by frontmatter type (knowledge notes)')
  .option('--category <category>', 'Filter results by frontmatter category substring')
  .action(async (queries: string[], opts: SearchOpts) => {
    const effectiveInput = opts.path ?? queries[0];
    const { frontmatter: frontmatterFilters, frontmatterContains } = frontmatterFiltersFor(opts);
    const scopeFilters = [...opts.scope, ...opts.folder];
    const hasFilters =
      (frontmatterFilters?.length ?? 0) > 0 ||
      (frontmatterContains?.length ?? 0) > 0 ||
      opts.tag.length > 0 ||
      scopeFilters.length > 0;
    if (!effectiveInput && !hasFilters) {
      program.help();
      return;
    }

    const isFilterOnlyMode = !effectiveInput && !opts.path;
    const exactFulltext = opts.mode === 'fulltext' && !isFilterOnlyMode;
    // No explicit --limit in filter-only mode → 0 (return all). Otherwise use the specified value or default 10.
    let parsedLimit: number;
    let threshold: number;
    let depth: number;
    let snippetLength: number | undefined;
    try {
      parsedLimit =
        opts.limit !== undefined
          ? parseCliIntegerOption('--limit', opts.limit, { min: 0 })
          : isFilterOnlyMode
            ? 0
            : 10;
      threshold = parseCliNumberOption('--threshold', opts.threshold, { min: 0, max: 1 });
      depth = parseCliIntegerOption('--depth', opts.depth, { min: 0 });
      snippetLength =
        opts.snippetLength !== undefined
          ? parseCliIntegerOption('--snippet-length', opts.snippetLength, { min: 0 })
          : undefined;
      if (
        opts.linkType !== undefined &&
        opts.linkType !== 'wiki' &&
        opts.linkType !== 'markdown' &&
        opts.linkType !== 'all'
      ) {
        throw new Error('Invalid --link-type: expected wiki, markdown, or all');
      }
    } catch (err) {
      failCliValidation(err, 2);
    }

    await init();

    let results;
    try {
      results = await search(effectiveInput ?? '', {
        mode: opts.mode,
        scope: scopeFilters.length > 0 ? scopeFilters : undefined,
        limit: exactFulltext ? 0 : parsedLimit,
        threshold,
        tag: opts.tag.length > 0 ? opts.tag : undefined,
        frontmatter: frontmatterFilters,
        frontmatterContains,
        related: opts.related ?? false,
        depth,
        direction: opts.direction,
        linkType: opts.linkType,
        snippetLength,
        notePath: opts.path,
        rerank: opts.rerank ?? false,
        anchors: opts.anchors ?? false,
        queries: !opts.path && queries.length > 1 ? queries : undefined,
      });
    } catch (err) {
      failAmbiguousPath(err);
      throw err;
    }

    if (opts.mode === 'fulltext' && !isFilterOnlyMode) {
      results = filterFulltextPhrase(results, effectiveInput ?? '');
      if (parsedLimit > 0) results = results.slice(0, parsedLimit);
    }

    await emitSearchResults(results, opts, effectiveInput ?? '', isFilterOnlyMode);
  });

/**
 * Fulltext mode is BM25 over tokens, so a multi-word query can return notes that
 * only contain part of it. The CLI contract is stricter: `--mode fulltext` keeps
 * only notes whose stored body contains the literal query, ignoring whitespace
 * differences introduced by extraction.
 */
function filterFulltextPhrase(
  results: Awaited<ReturnType<typeof search>>,
  query: string,
): Awaited<ReturnType<typeof search>> {
  const needle = query.replace(/\s+/g, '').toLowerCase();
  if (needle === '') return results;
  const contents = noteContentsByPath(results.map((result) => result.path));
  return results.filter((result) => {
    const body = contents.get(result.path);
    return (body ?? '').replace(/\s+/g, '').toLowerCase().includes(needle);
  });
}

/** Emit one search outcome: probe report, machine formats, tables, or Obsidian handoff. */
async function emitSearchResults(
  results: Awaited<ReturnType<typeof search>>,
  opts: SearchOpts,
  query: string,
  isFilterOnlyMode: boolean,
): Promise<void> {
  if (opts.probe === true && opts.brief !== true) {
    const report = probeCorpus(query, results.length);
    console.log(JSON.stringify({ query, hits: results, ...report }, null, 2));
    if (results.length === 0) process.exitCode = 1;
    return;
  }

  if (opts.json) {
    console.log(JSON.stringify(results, null, 2));
    if (results.length === 0) process.exitCode = 1;
    return;
  }

  if (opts.onlyPaths) {
    for (const r of results) {
      console.log(r.path);
    }
    if (results.length === 0) process.exitCode = 1;
    return;
  }

  if (opts.onlyAbsolutePaths) {
    for (const r of results) {
      console.log(path.join(config.vaultPath, r.path));
    }
    if (results.length === 0) process.exitCode = 1;
    return;
  }

  if (results.length === 0) {
    console.log('No results found.');
    process.exitCode = 1;
    return;
  }

  if (opts.related) {
    printRelatedTable(results, opts.extended ?? false);
  } else {
    printSearchTable(results, opts.extended ?? false, isFilterOnlyMode);
  }

  if (opts.open) {
    await openInObsidian(
      config.vaultPath,
      results.map((r) => r.path),
    );
  }
}

program
  .command('reindex [path]')
  .description('Reindex the vault or a specific file')
  .option('--force', 'Rebuild the full index; with a path, only retry that file')
  .option('--errors', 'Retry notes with indexing errors or rejected embeddings')
  .option(
    '--threads <count>',
    'Save local CPU embedding/reranking threads (0 for native auto); restart services to apply',
  )
  .action(async (filePath: string | undefined, opts: ReindexOpts) => {
    if (opts.errors && filePath) {
      failCliValidation(new Error('--errors reindexes the failed notes, so it takes no path'));
    }
    if (opts.threads !== undefined) {
      try {
        saveCpuThreads(
          parseCliIntegerOption('--threads', opts.threads, {
            min: 0,
            max: MAX_CPU_THREADS,
          }),
        );
      } catch (error) {
        failCliValidation(error);
      }
    }
    try {
      if (opts.errors) {
        await reindexFailedNotes();
        return;
      }
      await init();
      const result = await cliIndexer.reindex({ path: filePath, force: opts.force });
      if (filePath) console.log(JSON.stringify(result, null, 2));
      if (result.errors.length > 0) process.exitCode = 1;
    } finally {
      await cliIndexer.close();
      closeDb();
    }
  });

program
  .command('status')
  .description('Show indexing status and configuration')
  .option('--recent', 'Include recent activity log')
  .option('--errors', 'Include list of chunks that failed to embed')
  .action(async (opts: { recent?: boolean; errors?: boolean }) => {
    await init();
    const contextLength = await getIndexContextLength();
    const output: Record<string, unknown> = {
      vault: config.vaultPath,
      ...buildStatusPayload({ contextLength, version }),
    };
    if (opts.recent) {
      output.recent_activity = getStats().recentActivity;
    }
    if (opts.errors) {
      output.errors = getFailedChunks();
    }
    console.log(JSON.stringify(output, null, 2));
    reportChunkPolicyNotice(contextLength);
    const failedChunks = Number(output.failed_chunks ?? 0);
    if (!opts.errors && failedChunks > 0) {
      console.warn(
        `⚠️  ${failedChunks} chunk(s) have no embeddings (text search still works). Use --errors to see details.`,
      );
    }
  });

function failRead(error: string): void {
  console.log(JSON.stringify({ ok: false, error }));
  process.exitCode = 2;
}

function readRaw(paths: string[]): void {
  const multi = paths.length > 1;
  for (const notePath of paths) {
    const denied = isDeniedPath(notePath);
    if (denied) {
      failRead(`layer is not readable through this interface: ${notePath.split(/[\\/]/)[0]}`);
      continue;
    }
    const fullPath = path.join(config.vaultPath, notePath);
    if (multi) {
      const header = `── ${notePath} `;
      const line = header + '─'.repeat(Math.max(0, 72 - header.length));
      console.log(`\n${line}\n`);
    }
    if (isDocumentSource(notePath)) {
      const extracted = readCachedDocumentText(fullPath);
      if (extracted === null) {
        failRead(`no extracted text for ${notePath}; run bmd reindex first`);
        continue;
      }
      process.stdout.write(extracted);
      if (!extracted.endsWith('\n')) process.stdout.write('\n');
      continue;
    }
    if (!existsSync(fullPath)) {
      failRead(`file not found: ${notePath}`);
      continue;
    }
    const raw = readFileSync(fullPath, 'utf-8');
    process.stdout.write(raw);
    if (!raw.endsWith('\n')) process.stdout.write('\n');
  }
}

interface RawResource {
  path: string;
  bytes: number;
  content: string;
}

interface RawCollection {
  resources: Map<string, RawResource>;
  failures: Map<string, string>;
}

function isTextPath(relativePath: string): boolean {
  return TEXT_SUFFIXES.has(path.extname(relativePath).toLowerCase());
}

/** Explicit-only raw layers are verbatim; unindexed text files fall back to disk. */
function collectRawResources(
  paths: string[],
  results: ReturnType<typeof readNotes>,
  snippetLength: number | undefined,
): RawCollection {
  const resources = new Map<string, RawResource>();
  const failures = new Map<string, string>();
  for (const [index, result] of results.entries()) {
    const inputPath = paths[index]!;
    const explicit = isExplicitOnlyPath(inputPath);
    if (!explicit && result.found) continue;
    const policy = checkSingleFileRead(config.vaultPath, inputPath);
    if (!policy.ok) {
      if (!explicit) continue;
      // Indexed non-text documents cannot be read as raw text; their extracted
      // body is the intended representation.
      if (result.found && !isTextPath(inputPath)) continue;
      failures.set(result.path, policy.error);
      continue;
    }
    let content = readFileSync(policy.absolutePath, 'utf8');
    if (snippetLength !== undefined && content.length > snippetLength)
      content = content.slice(0, snippetLength);
    resources.set(result.path, { path: policy.relativePath, bytes: policy.bytes, content });
  }
  return { resources, failures };
}

function emitReadJson(
  results: ReturnType<typeof readNotes>,
  collection: RawCollection,
  paths: string[],
): void {
  const { resources, failures } = collection;
  if (results.length === 1 && failures.has(results[0]!.path)) {
    failRead(failures.get(results[0]!.path)!);
    return;
  }
  if (results.length === 1 && resources.has(results[0]!.path)) {
    console.log(
      JSON.stringify(
        {
          ...resources.get(results[0]!.path)!,
          note: 'Raw source layers are read-only pointers; do not copy their body into Knowledge or Memory.',
        },
        null,
        2,
      ),
    );
    return;
  }
  if (results.length === 1 && !results[0]!.found) {
    failRead(`file not found in the index or the readable layers: ${paths[0]}`);
    return;
  }
  const output = results.map((result) => {
    const error = failures.get(result.path);
    return error === undefined
      ? result
      : { path: result.path, found: false as const, suggestions: [], error };
  });
  console.log(JSON.stringify(output, null, 2));
  if (output.some((result) => !result.found && !resources.has(result.path))) process.exitCode = 2;
}

function emitReadText(results: ReturnType<typeof readNotes>, collection: RawCollection): void {
  const { resources, failures } = collection;
  const multi = results.length > 1;
  for (const r of results) {
    if (multi) {
      const header = `── ${r.path} `;
      const line = header + '─'.repeat(Math.max(0, 72 - header.length));
      console.log(`\n${line}\n`);
    }
    const failure = failures.get(r.path);
    if (failure !== undefined) {
      console.log(`Error: ${failure}`);
      process.exitCode = 2;
      continue;
    }
    const resource = resources.get(r.path);
    if (r.found || resource) {
      const content = resource?.content ?? (r.found ? r.content : '');
      process.stdout.write(content);
      if (!content.endsWith('\n')) process.stdout.write('\n');
      continue;
    }
    console.log(multi ? 'Not found.' : `Note "${r.path}" not found.`);
    if (r.suggestions.length > 0) {
      console.log('Did you mean:');
      for (const s of r.suggestions) console.log(`  · ${s}`);
    }
    process.exitCode = 2;
  }
}

program
  .command('read <paths...>')
  .description('Read note(s) by vault-relative path and print enriched content')
  .option('--snippet-length <n>', 'Max characters of content per note')
  .option('--no-related', 'Skip links and backlinks lookup')
  .option('--json', 'Output as JSON')
  .option('--raw', 'Output raw file content from vault (with frontmatter, no DB lookup)')
  .action(
    async (
      paths: string[],
      opts: { snippetLength?: string; related: boolean; json?: boolean; raw?: boolean },
    ) => {
      if (opts.raw) {
        readRaw(paths);
        return;
      }

      let snippetLength: number | undefined;
      try {
        snippetLength =
          opts.snippetLength !== undefined
            ? parseCliIntegerOption('--snippet-length', opts.snippetLength, { min: 0 })
            : undefined;
      } catch (err) {
        failCliValidation(err);
      }

      for (const notePath of paths) {
        if (isDeniedPath(notePath)) {
          failRead(
            `layer is not readable through this interface: ${notePath.split(/[\\/]/)[0] ?? ''}`,
          );
          return;
        }
      }

      await init();

      const results = readNotes(paths, {
        snippetLength,
        related: opts.related,
      });
      const collection = collectRawResources(paths, results, snippetLength);

      if (opts.json) emitReadJson(results, collection, paths);
      else emitReadText(results, collection);
    },
  );

program
  .command('watch')
  .description('Index continuously and watch the vault for changes (Ctrl-C to stop)')
  .option('--debounce <ms>', 'Milliseconds to wait after a file change (default: 2000)')
  .option('--detach', 'Start in the background and return immediately')
  .option('--stop', 'Stop the background watcher')
  .option('--status', 'Report whether the background watcher is running')
  .action(async (opts: { debounce?: string; detach?: boolean; stop?: boolean; status?: boolean }) => {
    if (opts.status) {
      const status = readWatcherStatus();
      process.stdout.write(`${JSON.stringify(status)}\n`);
      process.exit(status.running ? 0 : 1);
    }
    if (opts.stop) {
      const result = stopWatcher();
      process.stdout.write(
        result.stopped ? `Stopped background watcher (pid ${String(result.pid)}).\n` : 'No background watcher was running.\n',
      );
      process.exit(0);
    }
    if (opts.detach) {
      const result = startDetachedWatcher();
      process.stdout.write(`Background watcher: ${result.message}\n`);
      process.exit(result.started ? 0 : 1);
    }
    if (opts.debounce !== undefined) {
      try {
        config.debounce = parseCliIntegerOption('--debounce', opts.debounce, { min: 0 });
      } catch (err) {
        failCliValidation(err);
      }
    }
    const existing = readWatcherStatus();
    if (existing.running && existing.pid !== process.pid) {
      console.error(
        `Error: a background watcher is already running (pid ${String(existing.pid)}). Use "bmd watch --stop" first.`,
      );
      process.exit(2);
    }
    await init();
    cliIndexer.start();
    registerWatcher(process.pid);
    const heartbeat = setInterval(heartbeatWatcher, 15_000);
    heartbeat.unref();
    let closing = false;
    const stop = () => {
      if (closing) return;
      closing = true;
      clearInterval(heartbeat);
      void cliIndexer.close().finally(() => {
        unregisterWatcher();
        closeDb();
        process.exit(0);
      });
    };
    process.on('SIGINT', stop);
    process.on('SIGTERM', stop);
    process.stderr.write(
      `Watching ${config.vaultPath} (debounce ${config.debounce}ms). Ctrl-C to stop.\n`,
    );
    await new Promise<void>(() => undefined);
  });

/**
 * Resolve a user-supplied path to exactly one indexed note. An ambiguous basename
 * exits 2 with the candidates: guessing would outline the wrong document.
 */
function resolveSingleNote(input: string): string {
  const resolution = resolveNotePath(input);
  if (!resolution) {
    console.error(`Error: not found in the index: ${input}`);
    process.exit(2);
  }
  if (resolution.type === 'ambiguous') {
    console.error(`Found ${String(resolution.candidates.length)} matches:`);
    resolution.candidates.forEach((candidate, index) => {
      console.error(`  ${String(index + 1)}. ${candidate}`);
    });
    console.error('Use full path to disambiguate');
    process.exit(2);
  }
  return resolution.path;
}

interface OutlineOpts {
  json?: boolean;
  limit?: string;
}

program
  .command('outline <path>')
  .description('Show the heading structure (or transcript timeline) of one indexed note')
  .option('--json', 'Output as JSON')
  .option('--limit <n>', 'Maximum entries to print; 0 means no limit', '0')
  .action(async (input: string, opts: OutlineOpts) => {
    let limit: number;
    try {
      limit = parseCliIntegerOption('--limit', opts.limit ?? '0', { min: 0 });
    } catch (err) {
      failCliValidation(err, 2);
    }
    await init();
    try {
      const notePath = resolveSingleNote(input);
      const note = getNoteByPath(notePath);
      if (!note || note.content === '') {
        console.error(`Error: note has no stored text: ${notePath}`);
        process.exit(2);
      }
      const outline = buildOutline(notePath, note.content, limit);
      if (outline.entries.length === 0) {
        console.error(`No headings found in ${outline.kind} note: ${notePath}`);
        process.exit(1);
      }
      if (opts.json) {
        console.log(JSON.stringify(outline, null, 2));
        return;
      }
      console.log(formatOutline(outline).join('\n'));
    } finally {
      closeDb();
    }
  });

interface FindOpts {
  patterns?: string;
  files?: boolean;
  json?: boolean;
  limit?: string;
}

program
  .command('find <pattern>')
  .description('Find candidate directories (and with --files, files) among indexed paths')
  .option('--patterns <globs>', 'Extra comma-separated globs, matched alongside <pattern>')
  .option('--files', 'Match file names as well as directory names')
  .option('--json', 'Output as a JSON array')
  .option('--limit <n>', 'Maximum matches to print; 0 means no limit', '0')
  .action(async (pattern: string, opts: FindOpts) => {
    let patterns: RegExp[];
    let limit: number;
    try {
      patterns = compilePathPatterns([pattern, opts.patterns].filter(Boolean).join(','));
      limit = parseCliIntegerOption('--limit', opts.limit ?? '0', { min: 0 });
    } catch (err) {
      failCliValidation(err, 2);
    }
    await init();
    let matches: string[];
    try {
      matches = findPathMatches(listIndexedPaths(), patterns, { files: opts.files ?? false });
    } finally {
      closeDb();
    }
    if (limit > 0) matches = matches.slice(0, limit);
    if (matches.length === 0) process.exitCode = 1;
    if (opts.json) {
      console.log(JSON.stringify(matches, null, 2));
      return;
    }
    if (matches.length > 0) console.log(matches.join('\n'));
  });

interface GrepOpts {
  ignoreCase?: boolean;
  context?: string;
  after?: string;
  before?: string;
  limit?: string;
  onlyPaths?: boolean;
  json?: boolean;
}

/** -C sets both sides, then -A/-B win for the side they name. */
function grepWindow(opts: GrepOpts): { before: number; after: number } {
  const context =
    opts.context !== undefined ? parseCliIntegerOption('-C', opts.context, { min: 0 }) : 0;
  const before =
    opts.before !== undefined ? parseCliIntegerOption('-B', opts.before, { min: 0 }) : context;
  const after =
    opts.after !== undefined ? parseCliIntegerOption('-A', opts.after, { min: 0 }) : context;
  return { before, after };
}

program
  .command('grep <regex> [paths...]')
  .description('Search the text of every indexed note, including PDF/Office/transcript bodies')
  .option('-i, --ignore-case', 'Case-insensitive match')
  .option('-C, --context <n>', 'Show n lines before and after each hit')
  .option('-A, --after <n>', 'Show n lines after each hit')
  .option('-B, --before <n>', 'Show n lines before each hit')
  .option('--limit <n>', 'Stop after n hits; 0 means no limit', '0')
  .option('--only-paths', 'Output matching note paths one per line')
  .option('--json', 'Output as a JSON array of {path, line, text}')
  .action(async (source: string, prefixes: string[], opts: GrepOpts) => {
    let pattern: RegExp;
    let window: { before: number; after: number };
    let limit: number;
    try {
      pattern = compileGrepPattern(source, opts.ignoreCase ?? false);
      window = grepWindow(opts);
      limit = parseCliIntegerOption('--limit', opts.limit ?? '0', { min: 0 });
    } catch (err) {
      failCliValidation(err, 2);
    }
    await init();
    let outcome: ReturnType<typeof grepIndex>;
    try {
      outcome = grepIndex(pattern, { ...window, limit, prefixes });
    } finally {
      closeDb();
    }
    const { matches, ranges } = outcome;
    if (matches.length === 0) process.exitCode = 1;
    if (opts.json) {
      console.log(JSON.stringify(matches, null, 2));
      return;
    }
    if (opts.onlyPaths) {
      const paths = grepPaths(matches);
      if (paths.length > 0) console.log(paths.join('\n'));
      return;
    }
    const lines = formatGrepRanges(ranges, window.before > 0 || window.after > 0);
    if (lines.length > 0) console.log(lines.join('\n'));
  });

program
  .command('projects')
  .description('List projects from Memory/facts/projects (replaces vault_read.py projects)')
  .action(() => {
    console.log(JSON.stringify(projectIndex(config.vaultPath), null, 2));
  });

program
  .command('types')
  .description('List or toggle the indexable file types for this vault')
  .option('--disable <types...>', 'Stop indexing these types')
  .option('--enable <types...>', 'Index these types again')
  .option('--reset', 'Index every type again')
  .action(async (opts: { disable?: string[]; enable?: string[]; reset?: boolean }) => {
    const known = new Set(['md', ...SOURCE_KINDS]);
    const requested = [...(opts.disable ?? []), ...(opts.enable ?? [])].map((t) =>
      t.trim().toLowerCase(),
    );
    const unknown = requested.filter((type) => !known.has(type));
    if (unknown.length > 0) {
      failCliValidation(
        new Error(`unknown type(s): ${unknown.join(', ')}; known: ${[...known].join(', ')}`),
      );
    }
    const current = readVaultSettings(config.vaultPath);
    let disabled = new Set(current.disabledTypes);
    for (const type of opts.disable ?? []) disabled.add(type.trim().toLowerCase());
    for (const type of opts.enable ?? []) disabled.delete(type.trim().toLowerCase());
    if (opts.reset) disabled = new Set();
    const saved = writeVaultSettings(config.vaultPath, { disabledTypes: [...disabled] });
    if (opts.disable || opts.enable || opts.reset) {
      process.stderr.write(
        'Run "bmd reindex" to add newly enabled files and drop the disabled ones from the index.\n',
      );
    }
    console.log(
      JSON.stringify(
        {
          disabled_types: saved.disabledTypes,
          enabled_types: [...known].filter((type) => !saved.disabledTypes.includes(type)),
          extensions: Object.fromEntries(
            [...known].map((type) => [type, extensionsForType(type)]),
          ),
        },
        null,
        2,
      ),
    );
  });

program
  .command('report')
  .description('Index coverage per file type, plus files that produced no text (JSON)')
  .option('--failures <count>', 'How many parse failures to list', '50')
  .action(async (opts: { failures: string }) => {
    const limit = parseCliIntegerOption('--failures', opts.failures, { min: 0, max: 1000 });
    const diskPaths = scanVaultSources(config.vaultPath);
    const diskByType = countVaultFilesByType(diskPaths);
    await openIndexDatabase();
    try {
      const indexedByType = countIndexedByType();
      const emptyByType = countEmptyNotesByType();
      const failedByType = countParseFailuresByType();
      const disabled = new Set(config.disabledTypes);
      const types = [...new Set([...diskByType.keys(), ...indexedByType.keys()])].sort((a, b) => {
        if (a === 'md') return -1;
        if (b === 'md') return 1;
        return (diskByType.get(b) ?? 0) - (diskByType.get(a) ?? 0);
      });
      const stats = getStats();
      console.log(
        JSON.stringify(
          {
            vault: config.vaultPath,
            indexed_total: stats.total,
            searchable_total: stats.indexed,
            chunks: stats.chunks,
            disk_total: diskPaths.length,
            empty_total: countEmptyNotes(),
            failed_total: countParseFailures(),
            failed_chunks: stats.failedChunks,
            failed_indexing: stats.failedIndexing,
            last_indexed: stats.lastIndexed,
            db_size_mb:
              stats.dbSizeBytes !== null
                ? Math.round((stats.dbSizeBytes / 1024 / 1024) * 10) / 10
                : null,
            watcher: readWatcherStatus(),
            version,
            disabled_types: [...disabled].sort(),
            types: types.map((type) => ({
              type,
              on_disk: diskByType.get(type) ?? 0,
              indexed: indexedByType.get(type) ?? 0,
              empty: emptyByType.get(type) ?? 0,
              failed: failedByType.get(type) ?? 0,
              disabled: disabled.has(type),
            })),
            empty_notes: listEmptyNotes(200),
            failures: listParseFailures(limit),
          },
          null,
          2,
        ),
      );
    } finally {
      closeDb();
    }
  });

program
  .command('project <projectId>')
  .description('Read one project context (replaces vault_read.py project)')
  .action((projectId: string) => {
    try {
      console.log(JSON.stringify(projectContext(config.vaultPath, projectId), null, 2));
    } catch (error) {
      failRead(error instanceof Error ? error.message : String(error));
    }
  });

program.parseAsync(process.argv).catch((err) => {
  console.error('Error:', err instanceof Error ? err.message : String(err));
  process.exit(2);
});
