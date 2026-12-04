import { Command } from 'commander';
import { readPackageVersion } from '../runtime/package-version.js';
import { readServeStatus, startDetachedServe, stopServe } from '../runtime/serve-state.js';
import { ensureWatcherRunningForSearch } from '../runtime/watcher-state.js';
import type { SearchResult } from '../search/searcher.js';
import { writeSearchOutcome } from './search-emit.js';
import { buildSearchRequest, type SearchFlagInput } from './search-request.js';
import { requestServiceSearch } from './serve-client.js';

const version = readPackageVersion();

/** Vault-bound config discovery, loaded on demand by every command's action. */
async function resolveVault(dbPath: string | undefined): Promise<string> {
  const { discoverConfig } = await import('../vault/vault-config.js');
  discoverConfig(dbPath);
  const { config } = await import('../runtime/config.js');
  return config.vaultPath;
}

/**
 * Search and the query service are registered from their own module so a served
 * query never loads indexing, inference or storage code. Both the full CLI and
 * the lightweight entry call this, so the flags and the output contract exist
 * exactly once.
 */
export function registerSearchCommands(program: Command, options: { light: boolean }): void {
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
    .action(async (queries: string[], opts: SearchFlags) => {
      const dbPath = program.opts<{ db?: string }>().db;
      const vaultPath = await resolveVault(dbPath);
      // Keep the index fresh as a side effect of querying: one cheap liveness
      // check per query, a throttled detached spawn when it died. Fails silent.
      ensureWatcherRunningForSearch();
      const request = buildSearchRequest({
        queries,
        path: opts.path,
        mode: opts.mode,
        scope: opts.scope,
        folder: opts.folder,
        limit: opts.limit,
        threshold: opts.threshold,
        tag: opts.tag,
        frontmatter: opts.frontmatter,
        prop: opts.prop,
        related: opts.related,
        depth: opts.depth,
        direction: opts.direction,
        linkType: opts.linkType,
        snippetLength: opts.snippetLength,
        type: opts.type,
        category: opts.category,
        rerank: opts.rerank,
        anchors: opts.anchors,
      } satisfies SearchFlagInput);
      if (request.needsHelp) {
        program.help();
        return;
      }
      const { runSearchInProcess, renderOutcome } = await import('./search-command.js');
      // A served answer is the same result objects the in-process pipeline returns;
      // any failure (absent service, crash, timeout) falls back, so the CLI never
      // loses a query to the daemon. Reranking owns a model session and stays here.
      // Reranking owns a cross-encoder session and --probe scans the whole corpus;
      // both stay in this process rather than paying to ship the corpus across.
      const localOnly = opts.rerank === true || opts.probe === true;
      const served =
        options.light && !localOnly ? await requestServiceSearch(request.invocation) : null;
      let results: SearchResult[];
      try {
        results = served ? served.results : await runSearchInProcess(request.invocation);
      } catch (error) {
        const { failOnAmbiguousPath } = await import('./search-command.js');
        await failOnAmbiguousPath(error);
        throw error;
      }
      for (const line of served?.diagnostics ?? []) process.stderr.write(line);
      const rendered = await renderOutcome(
        results,
        opts,
        request.effectiveInput,
        request.isFilterOnlyMode,
        vaultPath,
      );
      await writeSearchOutcome(rendered, opts, results, vaultPath);
    });

  program
    .command('serve')
    .description('Run or inspect the local query service (named pipe, no TCP port)')
    .option('--status', 'Report whether the local query service is running')
    .option('--stop', 'Stop the local query service')
    .option('--run', 'Run the service in the foreground')
    .action(async (opts: { status?: boolean; stop?: boolean; run?: boolean }) => {
      if (opts.status) {
        const status = readServeStatus();
        process.stdout.write(`${JSON.stringify(status)}\n`);
        process.exit(status.running ? 0 : 1);
      }
      if (opts.stop) {
        const result = stopServe();
        process.stdout.write(
          result.stopped
            ? `Stopped query service (pid ${String(result.pid)}).\n`
            : 'No query service was running.\n',
        );
        process.exit(0);
      }
      if (opts.run) {
        await resolveVault(program.opts<{ db?: string }>().db);
        const { runServeProcess } = await import('./serve-server.js');
        await runServeProcess();
        return;
      }
      const result = startDetachedServe();
      process.stdout.write(`Query service: ${result.message}\n`);
      process.exit(result.started ? 0 : 1);
    });
}

/** The light program: root options, search and serve only. */
export function createSearchProgram(): Command {
  const program = new Command()
    .name('bmd')
    .description('Hybrid search over a vault of Markdown and documents (beyondmd)')
    .version(version)
    .option('--db <path>', 'Path to .bmd.db (auto-discovered from CWD by default)');
  program.hook('preAction', (_thisCommand, actionCommand) => {
    const output = actionCommand.opts<{
      json?: boolean;
      onlyPaths?: boolean;
      onlyAbsolutePaths?: boolean;
    }>();
    if (
      actionCommand.name() === 'search' &&
      !output.json &&
      !output.onlyPaths &&
      !output.onlyAbsolutePaths
    ) {
      void import('../inference/model-download-progress.js').then(
        ({ enableModelDownloadProgress }) => enableModelDownloadProgress(),
      );
    }
  });
  registerSearchCommands(program, { light: true });
  return program;
}

interface SearchFlags {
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
