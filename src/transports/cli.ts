import { Command } from 'commander';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { readCachedDocumentText } from '../content/document-source.js';
import { extensionsForType, isDocumentSource, SOURCE_KINDS } from '../content/source-formats.js';
import { parseCliIntegerOption } from '../contracts/cli-options.js';
import { getChunkPolicyStatus, getIndexContextLength } from '../indexing/chunk-policy.js';
import { createIndexService, openIndexDatabase } from '../indexing/index-service.js';
import { formatDuration, renderProgressLine } from '../indexing/indexer.js';
import { activeModelName, primeEmbeddingDim } from '../inference/embedder.js';
import { MAX_CPU_THREADS, saveCpuThreads } from '../inference/inference-settings.js';
import { enableModelDownloadProgress } from '../inference/model-download-progress.js';
import { config } from '../runtime/config.js';
import { readPackageVersion } from '../runtime/package-version.js';
import { readVaultSettings, writeVaultSettings } from '../runtime/vault-settings.js';
import {
  heartbeatWatcher,
  readWatcherStatus,
  registerWatcher,
  startDetachedWatcher,
  stopWatcher,
  unregisterWatcher,
} from '../runtime/watcher-state.js';
import { compilePathPatterns, findPathMatches } from '../search/find-paths.js';
import { compileGrepPattern, formatGrepRanges, grepIndex, grepPaths } from '../search/grep.js';
import { buildOutline, formatOutline } from '../search/outline.js';
import { readNotes } from '../search/searcher.js';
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
import { registerSearchCommands } from './search-cli.js';
import { buildStatusPayload } from './status-payload.js';

const version = readPackageVersion();

function failCliValidation(err: unknown, code = 1): never {
  console.error('Error:', err instanceof Error ? err.message : String(err));
  process.exit(code);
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

/**
 * Name the CLI was invoked as, so help and usage match the binary the user typed.
 * Falls back to the canonical name for anything else (`tsx src/cli.ts`, custom symlinks).
 */
const program = new Command()
  .name('bmd')
  .description('Hybrid search over a vault of Markdown and documents (beyondmd)')
  .version(version)
  .option('--db <path>', 'Path to .bmd.db (auto-discovered from CWD by default)');

program.hook('preAction', (_thisCommand, actionCommand) => {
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

registerSearchCommands(program, { light: true });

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
  .action(
    async (opts: { debounce?: string; detach?: boolean; stop?: boolean; status?: boolean }) => {
      if (opts.status) {
        const status = readWatcherStatus();
        process.stdout.write(`${JSON.stringify(status)}\n`);
        process.exit(status.running ? 0 : 1);
      }
      if (opts.stop) {
        const result = stopWatcher();
        process.stdout.write(
          result.stopped
            ? `Stopped background watcher (pid ${String(result.pid)}).\n`
            : 'No background watcher was running.\n',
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
      // Kept referenced on purpose: between this point and chokidar's first
      // persistent watcher (hundreds of ms), the run loop would otherwise drain
      // and exit 0 — a detached watcher would die before it ever saw a change.
      // `stop` below exits the process explicitly, so nothing leaks.
      const heartbeat = setInterval(heartbeatWatcher, 15_000);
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
    },
  );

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
  .action((opts: { disable?: string[]; enable?: string[]; reset?: boolean }) => {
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
          extensions: Object.fromEntries([...known].map((type) => [type, extensionsForType(type)])),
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
            disabled_types: [...disabled].sort((a, b) => a.localeCompare(b)),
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
