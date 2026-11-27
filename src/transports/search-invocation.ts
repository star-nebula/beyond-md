import type { SearchOptions, SearchResult } from '../search/searcher.js';
import { search } from '../search/searcher.js';
import { noteContentsByPath } from '../storage/note-contents.js';

/**
 * One search request, described independently of how it is transported, so the
 * in-process CLI path and the local service run exactly the same pipeline.
 */
export interface SearchInvocation {
  input: string;
  options: SearchOptions;
  /** `--mode fulltext` keeps only bodies that contain the literal query. */
  fulltextPhrase?: string;
  /** Re-slice after the phrase filter; 0 means "no limit". */
  limitAfterFilter?: number;
}

/**
 * Fulltext mode is BM25 over tokens, so a multi-word query can return notes that
 * only contain part of it. The CLI contract is stricter: `--mode fulltext` keeps
 * only notes whose stored body contains the literal query, ignoring whitespace
 * differences introduced by extraction.
 */
function filterFulltextPhrase(results: SearchResult[], query: string): SearchResult[] {
  const needle = query.replace(/\s+/g, '').toLowerCase();
  if (needle === '') return results;
  const contents = noteContentsByPath(results.map((result) => result.path));
  return results.filter((result) => {
    const body = contents.get(result.path);
    return (body ?? '').replace(/\s+/g, '').toLowerCase().includes(needle);
  });
}

/** Run the retrieval and the CLI-level post-processing in the documented order. */
export async function performSearch(invocation: SearchInvocation): Promise<SearchResult[]> {
  let results = await search(invocation.input, invocation.options);
  if (invocation.fulltextPhrase !== undefined) {
    results = filterFulltextPhrase(results, invocation.fulltextPhrase);
    const cap = invocation.limitAfterFilter ?? 0;
    if (cap > 0) {
      results = results.slice(0, cap);
    }
  }
  return results;
}
