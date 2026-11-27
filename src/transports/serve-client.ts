import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { connect, type Socket } from 'node:net';
import { config } from '../runtime/config.js';
import { readServeStatus, serveEndpoint, startDetachedServe } from '../runtime/serve-state.js';
import type { SearchResult } from '../search/searcher.js';
import type { SearchInvocation } from './search-invocation.js';
import { encodeRequest, parseResponse } from './serve-wire.js';

export interface ServiceSearchOutcome {
  results: SearchResult[];
  /** stderr lines the in-process pipeline would have printed, replayed verbatim. */
  diagnostics: string[];
}

const FIRST_CONNECT_MS = 200;
const CONNECT_POLL_MS = 40;
const CONNECT_DEADLINE_MS = 2_500;
const REQUEST_TIMEOUT_MS = 20_000;

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** Connect to the service endpoint; resolves null when nothing is listening. */
function connectOnce(timeoutMs: number): Promise<Socket | null> {
  return new Promise((resolve) => {
    const socket = connect(serveEndpoint());
    let settled = false;
    const settle = (value: Socket | null): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.removeListener('connect', onConnect);
      socket.removeListener('error', onError);
      if (value === null) socket.destroy();
      resolve(value);
    };
    const onConnect = (): void => settle(socket);
    const onError = (): void => settle(null);
    const timer = setTimeout(() => settle(null), timeoutMs);
    timer.unref();
    socket.once('connect', onConnect);
    socket.once('error', onError);
  });
}

/** One request/response exchange over an established connection. */
function exchange(
  socket: Socket,
  requestId: string,
  invocation: SearchInvocation,
  timeoutMs: number,
): Promise<ServiceSearchOutcome | null> {
  return new Promise((resolve) => {
    let buffer = '';
    let settled = false;
    const settle = (value: ServiceSearchOutcome | null): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.destroy();
      resolve(value);
    };
    const timer = setTimeout(() => settle(null), timeoutMs);
    timer.unref();
    socket.setEncoding('utf8');
    socket.on('data', (chunk: string) => {
      buffer += chunk;
      const newline = buffer.indexOf('\n');
      if (newline === -1) return;
      let response;
      try {
        response = parseResponse(buffer.slice(0, newline));
      } catch {
        settle(null);
        return;
      }
      if (response.id !== requestId || !response.ok) {
        // The in-process path reproduces the same failure; do not guess here.
        settle(null);
        return;
      }
      settle({ results: response.results, diagnostics: response.diagnostics });
    });
    socket.on('error', () => settle(null));
    socket.on('close', () => settle(null));
    socket.write(encodeRequest(requestId, invocation));
  });
}

/**
 * Ask the local service to run this search. Returns null on any failure — no
 * listener, a protocol mismatch, an error response, or a timeout — and the caller
 * falls back to the in-process pipeline unchanged.
 *
 * When nothing is running, a detached `bmd serve --run` is spawned and the
 * connection is retried until CONNECT_DEADLINE_MS, so the first query after boot
 * still completes in this process.
 */
export async function requestServiceSearch(
  invocation: SearchInvocation,
): Promise<ServiceSearchOutcome | null> {
  if (process.env.BMD_SERVE_DISABLED === '1') return null;
  let socket = await connectOnce(FIRST_CONNECT_MS);
  if (socket === null) {
    // A vault with no index yet has nothing to serve: the first query creates it
    // in-process, and a daemon would only hold the half-built database open.
    if (!existsSync(config.dbPath)) return null;
    const status = readServeStatus();
    // A live record whose pipe refuses connections (a restarting service, or a
    // stale endpoint) gets the same bounded retry, not a second daemon.
    if (!status.running) {
      const started = startDetachedServe();
      if (!started.started) return null;
    }
    let waited = 0;
    while (socket === null && waited < CONNECT_DEADLINE_MS) {
      await sleep(CONNECT_POLL_MS);
      waited += CONNECT_POLL_MS;
      socket = await connectOnce(CONNECT_POLL_MS * 4);
    }
    if (socket === null) return null;
  }
  return exchange(socket, randomUUID(), invocation, REQUEST_TIMEOUT_MS);
}
