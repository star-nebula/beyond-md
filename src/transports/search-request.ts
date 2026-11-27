import { parseCliIntegerOption, parseCliNumberOption } from '../contracts/cli-options.js';
import type { SearchOptions } from '../search/searcher.js';
import type { SearchInvocation } from './search-invocation.js';

/**
 * Raw search flags exactly as they arrive from commander (or the direct parser).
 * Keeping one shape for both entry points is what makes the served and in-process
 * paths produce identical queries.
 */
export interface SearchFlagInput {
  queries: string[];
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
  type?: string;
  category?: string;
  rerank?: boolean;
  anchors?: boolean;
}

export interface SearchRequest {
  invocation: SearchInvocation;
  isFilterOnlyMode: boolean;
  parsedLimit: number;
  effectiveInput: string;
  /** No query and no filter: the CLI must show help instead of searching. */
  needsHelp: boolean;
}

/**
 * --type / --category map onto indexed frontmatter, mirroring vault_read knowledge.
 *
 * Both are pushed into the retrieval predicate as `field:value` filters: `--type` is
 * a whole-value match, `--category` a substring one. Filtering AFTER retrieval is what
 * made a narrow filter return nothing at the default limit — the pool had already been
 * truncated before the filter ever ran.
 */
function frontmatterFiltersFor(flags: SearchFlagInput): {
  frontmatter: string[] | undefined;
  frontmatterContains: string[] | undefined;
} {
  const frontmatter = [...flags.frontmatter, ...flags.prop];
  if (flags.type !== undefined) frontmatter.push(`type:${flags.type}`);
  const frontmatterContains =
    flags.category !== undefined ? [`category:${flags.category}`] : undefined;
  return {
    frontmatter: frontmatter.length > 0 ? frontmatter : undefined,
    frontmatterContains,
  };
}

/**
 * Resolve the CLI's search flags into one invocation: defaults, validation ranges
 * and the fulltext phrase contract all live here, so no transport can drift.
 * Throws the same validation errors the CLI has always reported (exit 2).
 */
export function buildSearchRequest(flags: SearchFlagInput): SearchRequest {
  const effectiveInput = flags.path ?? flags.queries[0];
  const { frontmatter: frontmatterFilters, frontmatterContains } = frontmatterFiltersFor(flags);
  const scopeFilters = [...flags.scope, ...flags.folder];
  const hasFilters =
    (frontmatterFilters?.length ?? 0) > 0 ||
    (frontmatterContains?.length ?? 0) > 0 ||
    flags.tag.length > 0 ||
    scopeFilters.length > 0;

  const isFilterOnlyMode = !effectiveInput && !flags.path;
  const exactFulltext = flags.mode === 'fulltext' && !isFilterOnlyMode;

  const parsedLimit =
    flags.limit !== undefined
      ? parseCliIntegerOption('--limit', flags.limit, { min: 0 })
      : isFilterOnlyMode
        ? 0
        : 10;
  const threshold = parseCliNumberOption('--threshold', flags.threshold, { min: 0, max: 1 });
  const depth = parseCliIntegerOption('--depth', flags.depth, { min: 0 });
  const snippetLength =
    flags.snippetLength !== undefined
      ? parseCliIntegerOption('--snippet-length', flags.snippetLength, { min: 0 })
      : undefined;
  if (
    flags.linkType !== undefined &&
    flags.linkType !== 'wiki' &&
    flags.linkType !== 'markdown' &&
    flags.linkType !== 'all'
  ) {
    throw new Error('Invalid --link-type: expected wiki, markdown, or all');
  }

  const options: SearchOptions = {
    mode: flags.mode,
    scope: scopeFilters.length > 0 ? scopeFilters : undefined,
    limit: exactFulltext ? 0 : parsedLimit,
    threshold,
    tag: flags.tag.length > 0 ? flags.tag : undefined,
    frontmatter: frontmatterFilters,
    frontmatterContains,
    related: flags.related ?? false,
    depth,
    direction: flags.direction,
    linkType: flags.linkType,
    snippetLength,
    notePath: flags.path,
    rerank: flags.rerank ?? false,
    anchors: flags.anchors ?? false,
    queries: !flags.path && flags.queries.length > 1 ? flags.queries : undefined,
  };

  return {
    invocation: {
      input: effectiveInput ?? '',
      options,
      ...(exactFulltext ? { fulltextPhrase: effectiveInput ?? '' } : {}),
      ...(flags.mode === 'fulltext' && !isFilterOnlyMode ? { limitAfterFilter: parsedLimit } : {}),
    },
    isFilterOnlyMode,
    parsedLimit,
    effectiveInput: effectiveInput ?? '',
    needsHelp: !effectiveInput && !hasFilters,
  };
}
