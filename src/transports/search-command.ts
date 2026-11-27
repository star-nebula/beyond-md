import type { SearchResult } from '../search/searcher.js';
import type { EmitSearchOptions, RenderedSearch } from './search-emit.js';
import type { SearchInvocation } from './search-invocation.js';

/**
 * The command layer: load the heavy modules only when they are actually needed.
 * The light entry imports this file to run a search, and nothing here pulls in
 * indexing, inference or storage until the in-process fallback is chosen.
 */
export async function runSearchInProcess(invocation: SearchInvocation): Promise<SearchResult[]> {
  const [{ initSearchRuntime }, { performSearch }] = await Promise.all([
    import('./search-runtime.js'),
    import('./search-invocation.js'),
  ]);
  await initSearchRuntime();
  return performSearch(invocation);
}

/**
 * Keep the long-standing ambiguity contract: list every candidate and exit 2.
 * The served path cannot answer an ambiguous path, so it falls back here and
 * the caller sees exactly the same message as the in-process path.
 */
export async function failOnAmbiguousPath(err: unknown): Promise<void> {
  const { isAmbiguousNotePathError } = await import('../search/searcher.js');
  if (!isAmbiguousNotePathError(err)) return;
  process.stderr.write(`Found ${err.candidates.length} matches:\n`);
  err.candidates.forEach((candidate, index) => {
    process.stderr.write(`  ${String(index + 1)}. ${candidate}\n`);
  });
  process.stderr.write('Use full path to disambiguate\n');
  process.exit(2);
}

/**
 * Render one outcome with this process's terminal width and colors. JSON and
 * path-only formats skip the table renderer entirely, so a served `--json`
 * query never pays for it.
 */
export async function renderOutcome(
  results: SearchResult[],
  opts: EmitSearchOptions,
  query: string,
  isFilterOnlyMode: boolean,
  vaultPath: string,
): Promise<RenderedSearch> {
  if (opts.probe === true && opts.brief !== true) {
    const { probeCorpus } = await import('../search/probe.js');
    const report = probeCorpus(query, results.length);
    return {
      text: `${JSON.stringify({ query, hits: results, ...report }, null, 2)}\n`,
      exitCode: results.length === 0 ? 1 : 0,
      printedTable: false,
    };
  }
  const machineMode = opts.json || opts.onlyPaths || opts.onlyAbsolutePaths;
  if (machineMode) {
    const { renderMachineResults } = await import('./search-output.js');
    return { ...renderMachineResults(results, opts, vaultPath), printedTable: false };
  }
  const { renderStandardSearchResults } = await import('./search-output.js');
  const rendered = renderStandardSearchResults(
    results,
    opts,
    isFilterOnlyMode,
    vaultPath,
    process.stdout.columns,
  );
  return { ...rendered, printedTable: results.length > 0 };
}
