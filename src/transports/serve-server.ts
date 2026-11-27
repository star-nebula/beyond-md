import { statSync, unlinkSync } from 'node:fs';
import { createServer, type Server, type Socket } from 'node:net';
import path from 'node:path';
import { openIndexDatabase } from '../indexing/index-service.js';
import { activeModelName, primeEmbeddingDim } from '../inference/embedder.js';
import { config } from '../runtime/config.js';
import {
  heartbeatServe,
  registerServe,
  serveEndpoint,
  serveIdleTimeoutMs,
  unregisterServe,
} from '../runtime/serve-state.js';
import { isAmbiguousNotePathError, type SearchResult } from '../search/searcher.js';
import {
  applyDbConfigDefaults,
  closeDb,
  getDbVersion,
  getStoredEmbeddingDim,
  getStoredModel,
} from '../storage/db.js';
import { performSearch } from './search-invocation.js';
import { parseRequest, requestInvocation } from './serve-protocol.js';
import {
  encodeResponse,
  type ServeFailureResponse,
  type ServeSuccessResponse,
} from './serve-wire.js';

export interface ServeRuntime {
  endpoint: string;
  pid: number;
}

/**
 * Capture the stderr notices the in-process pipeline would print so they can be
 * replayed on the client's stderr after the answer arrives. Results are
 * unchanged; only diagnostics travel alongside them.
 */
function createDiagnosticsSink(): { diagnostics: string[]; restore: () => void } {
  const diagnostics: string[] = [];
  const original = process.stderr.write.bind(process.stderr);
  process.stderr.write = (chunk: string | Uint8Array, ...rest: unknown[]): boolean => {
    diagnostics.push(String(chunk));
    return original(chunk, ...(rest as [BufferEncoding?]));
  };
  return { diagnostics, restore: () => (process.stderr.write = original) };
}

/** File identity of the index plus its WAL; any touched file means "look again". */
function indexSignature(): string {
  const dbPath = config.dbPath;
  const files = [dbPath, `${dbPath}-wal`];
  return files
    .map((file) => {
      try {
        const stats = statSync(file);
        return `${path.basename(file)}:${String(stats.size)}:${String(Math.round(stats.mtimeMs))}`;
      } catch {
        return `${path.basename(file)}:missing`;
      }
    })
    .join('|');
}

/**
 * A resident process must never answer from a snapshot older than the on-disk
 * index. The version row is the same cross-process counter the search cache uses;
 * the file signature catches a replaced or truncated index that did not bump it.
 * Reopening is only paid when something actually changed.
 */
function createIndexRefresher(): () => Promise<void> {
  let version: number | undefined;
  let signature: string | undefined;
  return async () => {
    const currentSignature = indexSignature();
    const currentVersion = getDbVersion();
    if (version === undefined || signature === undefined) {
      version = currentVersion;
      signature = currentSignature;
      return;
    }
    if (currentVersion === version && currentSignature === signature) return;
    closeDb();
    await openIndexDatabase();
    applyDbConfigDefaults();
    const stored = getStoredModel();
    if (stored && stored !== activeModelName()) {
      process.stderr.write(
        `[warn] Embedding model mismatch: DB has "${stored}", current env has "${activeModelName()}". Restore the recorded model or use full reindex --force.\n`,
      );
    }
    const dimension = getStoredEmbeddingDim();
    if (dimension !== null) primeEmbeddingDim(dimension);
    version = getDbVersion();
    signature = indexSignature();
  };
}

/**
 * Run the local query service until SIGINT/SIGTERM or the idle timeout. It never
 * writes to the index: opening the database only prepares the read path, and the
 * idle timer keeps the process alive between queries.
 */
export async function runServeProcess(): Promise<ServeRuntime> {
  await openIndexDatabase();
  applyDbConfigDefaults();
  const stored = getStoredModel();
  if (stored && stored !== activeModelName()) {
    process.stderr.write(
      `[warn] Embedding model mismatch: DB has "${stored}", current env has "${activeModelName()}". Restore the recorded model or use full reindex --force.\n`,
    );
  }
  const dimension = getStoredEmbeddingDim();
  if (dimension !== null) primeEmbeddingDim(dimension);

  const refreshIndex = createIndexRefresher();
  // Searches share one SQLite connection and one stderr sink, so they run one at
  // a time. A query queue is cheaper than concurrent access to either.
  let searchQueue: Promise<unknown> = Promise.resolve();
  const serialized = <T>(work: () => Promise<T>): Promise<T> => {
    const next = searchQueue.then(work, work);
    searchQueue = next.catch(() => undefined);
    return next;
  };
  const endpoint = serveEndpoint();
  const idleMs = serveIdleTimeoutMs();
  let idleTimer: NodeJS.Timeout | undefined;
  let closing = false;
  let inFlight = 0;
  const sockets = new Set<Socket>();

  const shutdown = (): void => {
    if (closing) return;
    closing = true;
    if (idleTimer) clearTimeout(idleTimer);
    for (const socket of sockets) socket.destroy();
    server.close();
    unregisterServe();
    closeDb();
    process.exit(0);
  };

  const armIdle = (): void => {
    if (idleTimer) clearTimeout(idleTimer);
    if (idleMs <= 0 || inFlight > 0) return;
    idleTimer = setTimeout(shutdown, idleMs);
    idleTimer.unref();
  };

  const server: Server = createServer({ allowHalfOpen: false }, (socket) => {
    if (closing) {
      socket.destroy();
      return;
    }
    sockets.add(socket);
    socket.setEncoding('utf8');
    let buffer = '';
    let busy = false;
    armIdle();
    socket.on('data', (chunk: string) => {
      buffer += chunk;
      if (busy) return;
      const newline = buffer.indexOf('\n');
      if (newline === -1) return;
      const line = buffer.slice(0, newline);
      buffer = '';
      busy = true;
      inFlight++;
      void serialized(() => handleRequest(socket, line, refreshIndex))
        .catch(() => undefined)
        .finally(() => {
          busy = false;
          inFlight--;
          armIdle();
        });
    });
    socket.on('close', () => sockets.delete(socket));
    socket.on('error', () => sockets.delete(socket));
  });

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(endpoint, () => {
      registerServe(endpoint);
      armIdle();
      resolve();
    });
  });
  const heartbeat = setInterval(heartbeatServe, 15_000);
  heartbeat.unref();
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
  process.on('exit', () => {
    unregisterServe();
    try {
      unlinkSync(endpoint);
    } catch {
      // Windows removes the pipe itself; a leftover socket file is best effort.
    }
  });

  return { endpoint, pid: process.pid };
}

async function handleRequest(
  socket: Socket,
  line: string,
  refreshIndex: () => Promise<void>,
): Promise<void> {
  let requestId = '';
  const sink = createDiagnosticsSink();
  let results: SearchResult[];
  try {
    const request = parseRequest(line);
    requestId = request.id;
    await refreshIndex();
    results = await performSearch(requestInvocation(request));
  } catch (error) {
    sink.restore();
    const failure: ServeFailureResponse = {
      id: requestId,
      ok: false,
      error: {
        name: isAmbiguousNotePathError(error) ? 'AmbiguousNotePathError' : 'Error',
        message: error instanceof Error ? error.message : String(error),
        ...(isAmbiguousNotePathError(error) ? { candidates: error.candidates } : {}),
      },
      diagnostics: sink.diagnostics,
    };
    socket.write(encodeResponse(failure));
    return;
  }
  sink.restore();
  const response: ServeSuccessResponse = {
    id: requestId,
    ok: true,
    results,
    diagnostics: sink.diagnostics,
  };
  socket.write(encodeResponse(response));
}
