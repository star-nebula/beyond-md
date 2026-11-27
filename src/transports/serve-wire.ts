import type { SearchResult } from '../search/searcher.js';
import type { SearchInvocation } from './search-invocation.js';

interface ServeErrorPayload {
  name: string;
  message: string;
  candidates?: string[];
}

export interface ServeSuccessResponse {
  id: string;
  ok: true;
  results: SearchResult[];
  /** stderr lines the in-process pipeline would have printed, replayed verbatim. */
  diagnostics: string[];
}

export interface ServeFailureResponse {
  id: string;
  ok: false;
  error: ServeErrorPayload;
  diagnostics: string[];
}

export type ServeResponse = ServeSuccessResponse | ServeFailureResponse;

/** Build a request frame from the CLI-side invocation and a unique id. */
export function encodeRequest(id: string, invocation: SearchInvocation): string {
  return `${JSON.stringify({ id, action: 'search', invocation })}\n`;
}

export function encodeResponse(response: ServeResponse): string {
  return `${JSON.stringify(response)}\n`;
}

/**
 * Decode one response frame. The client only checks envelope identity; a bad
 * frame is a fallback signal, never a guess about the answer.
 */
export function parseResponse(line: string): ServeResponse {
  const raw = JSON.parse(line) as ServeResponse;
  if (typeof raw.id !== 'string' || typeof raw.ok !== 'boolean') {
    throw new Error('Invalid response frame');
  }
  return raw;
}
