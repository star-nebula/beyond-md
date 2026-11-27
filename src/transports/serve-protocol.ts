import { z } from 'zod';
import { formatValidationError } from '../contracts/boundary-validation.js';
import type { SearchOptions } from '../search/searcher.js';
import type { SearchInvocation } from './search-invocation.js';

const SearchModeSchema = z.enum(['hybrid', 'semantic', 'fulltext', 'title']);
const DirectionSchema = z.enum(['outgoing', 'backlinks', 'both']);
const LinkTypeSchema = z.enum(['wiki', 'markdown', 'all']);

/**
 * The wire shape of `SearchOptions`. The CLI normalizes repeatable flags into
 * arrays before calling the searcher, so the service only has to accept those.
 */
const SearchOptionsWireSchema = z.object({
  mode: SearchModeSchema.optional(),
  scope: z.array(z.string()).optional(),
  limit: z.number().int().min(0).optional(),
  threshold: z.number().min(0).max(1).optional(),
  tag: z.array(z.string()).optional(),
  frontmatter: z.array(z.string()).optional(),
  frontmatterContains: z.array(z.string()).optional(),
  related: z.boolean().optional(),
  depth: z.number().int().min(0).optional(),
  direction: DirectionSchema.optional(),
  linkType: LinkTypeSchema.optional(),
  snippetLength: z.number().int().min(0).optional(),
  notePath: z.string().optional(),
  rerank: z.boolean().optional(),
  queries: z.array(z.string()).optional(),
  anchors: z.boolean().optional(),
});

/**
 * One newline-delimited JSON exchange over the local query pipe. The request
 * carries everything the CLI resolved, so the service runs the same pipeline and
 * returns the same result objects.
 */
const SearchInvocationSchema = z.object({
  input: z.string(),
  options: SearchOptionsWireSchema,
  fulltextPhrase: z.string().optional(),
  limitAfterFilter: z.number().int().min(0).optional(),
});

const ServeRequestSchema = z.object({
  id: z.string(),
  action: z.literal('search'),
  invocation: SearchInvocationSchema,
});

export type ServeRequest = z.infer<typeof ServeRequestSchema>;

/** `SearchOptions` the service received, proven to match the searcher contract. */
export function requestInvocation(request: ServeRequest): SearchInvocation {
  const invocation = request.invocation;
  const options = invocation.options as SearchOptions;
  return {
    input: invocation.input,
    options,
    ...(invocation.fulltextPhrase === undefined
      ? {}
      : { fulltextPhrase: invocation.fulltextPhrase }),
    ...(invocation.limitAfterFilter === undefined
      ? {}
      : { limitAfterFilter: invocation.limitAfterFilter }),
  };
}

export function parseRequest(line: string): ServeRequest {
  let raw: unknown;
  try {
    raw = JSON.parse(line);
  } catch (error) {
    throw new Error(
      `Invalid request frame: ${error instanceof Error ? error.message : 'parse error'}`,
      { cause: error },
    );
  }
  const parsed = ServeRequestSchema.safeParse(raw);
  if (!parsed.success) throw new Error(formatValidationError('request', parsed.error));
  return parsed.data;
}
