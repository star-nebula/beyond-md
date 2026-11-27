import type { SearchResult } from '../search/searcher.js';

export interface RenderedSearch {
  text: string;
  exitCode: number;
  printedTable: boolean;
}

export interface EmitSearchOptions {
  json?: boolean;
  onlyPaths?: boolean;
  onlyAbsolutePaths?: boolean;
  extended?: boolean;
  related?: boolean;
  probe?: boolean;
  brief?: boolean;
  open?: boolean;
}

/**
 * Emit a rendered outcome: stdout text, then the exit code, then the optional
 * Obsidian handoff. Used after both a served and an in-process search.
 */
export async function writeSearchOutcome(
  rendered: RenderedSearch,
  opts: EmitSearchOptions,
  results: SearchResult[],
  vaultPath: string,
): Promise<void> {
  process.stdout.write(rendered.text);
  if (rendered.exitCode !== 0) process.exitCode = rendered.exitCode;
  if (opts.open && rendered.printedTable) {
    const { openInObsidian } = await import('./open-in-obsidian.js');
    await openInObsidian(
      vaultPath,
      results.map((r) => r.path),
    );
  }
}
