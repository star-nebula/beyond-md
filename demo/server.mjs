// Minimal demo HTTP layer for bmd (beyond-md).
//
// Zero npm dependencies: only node:http/node:child_process/node:fs/node:path.
// Every /search request spawns the CLI once, reads its stdout JSON array, and
// returns it as-is after trimming to a small field set. This is a demo, not a
// production service: no auth, no caching, no streaming, no persistence.
//
// Field trimming (documented in README "演示（Demo）"): the CLI's --json output
// carries many fields (tags, aliases, scores, anchors, links, ...). The demo
// keeps only path/title/snippet/score/source and the original `rank`, so the
// browser payload stays small while result ordering stays traceable to the CLI.

import { spawn } from 'node:child_process';
import { accessSync, constants, statSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(HERE, '..');
const PUBLIC_DIR = path.join(HERE, 'public');

const PORT = Number(process.env.DEMO_PORT || 8080);
const VAULT = process.env.DEMO_VAULT;
const CLI_PATH = path.resolve(REPO_ROOT, process.env.DEMO_CLI || 'dist/src/cli.js');

const MAX_CONCURRENCY = 2;
const CLI_TIMEOUT_MS = 60_000;
const MAX_QUERY_LEN = 200;
const MIN_LIMIT = 1;
const MAX_LIMIT = 50;
const DEFAULT_LIMIT = 10;
const STDERR_EXCERPT = 2000;
const KEPT_FIELDS = ['path', 'title', 'snippet', 'score', 'source', 'rank'];

// ---------------------------------------------------------------------------
// Startup checks: the corpus must exist, be a directory, and be writable
// because the CLI writes its index `.bmd.db` (and cache) inside the vault.
// ---------------------------------------------------------------------------
function failStartup(message) {
  process.stderr.write(`[demo] ${message}\n`);
  process.exit(1);
}

if (!VAULT) {
  failStartup('DEMO_VAULT is required (path to a writable vault directory).');
}

const vaultRoot = path.resolve(VAULT);
try {
  if (!statSync(vaultRoot).isDirectory()) {
    failStartup(`DEMO_VAULT is not a directory: ${vaultRoot}`);
  }
} catch {
  failStartup(`DEMO_VAULT does not exist: ${vaultRoot}`);
}
try {
  accessSync(vaultRoot, constants.W_OK);
} catch {
  failStartup(`DEMO_VAULT is not writable: ${vaultRoot}`);
}
// Prove writability for real: fs.accessSync(W_OK) is a no-op for directories on
// Windows, so write a probe file and remove it.
try {
  const { writeFile, unlink } = await import('node:fs/promises');
  const probe = path.join(vaultRoot, `.bmd-demo-writecheck-${process.pid}`);
  await writeFile(probe, 'ok');
  await unlink(probe);
} catch (error) {
  failStartup(`DEMO_VAULT is not writable: ${vaultRoot} (${String(error)})`);
}
try {
  statSync(CLI_PATH);
} catch {
  failStartup(`DEMO_CLI not found: ${CLI_PATH} (run \`npm run build\` first).`);
}

// ---------------------------------------------------------------------------
// Child-process concurrency limiter: at most MAX_CONCURRENCY CLI processes run
// at once; extra requests wait in a FIFO queue.
// ---------------------------------------------------------------------------
let activeChildren = 0;
const waiting = [];

function acquireSlot() {
  if (activeChildren < MAX_CONCURRENCY) {
    activeChildren += 1;
    return Promise.resolve();
  }
  return new Promise((resolve) => waiting.push(resolve));
}

function releaseSlot() {
  const next = waiting.shift();
  if (next) {
    next(); // hand the slot straight to the next waiter
  } else {
    activeChildren -= 1;
  }
}

// ---------------------------------------------------------------------------
// Run one CLI search. Resolves with { ok, results } or { ok:false, error }.
// ---------------------------------------------------------------------------
function runCliSearch(query, limit) {
  return new Promise((resolve) => {
    const args = [CLI_PATH, 'search', query, '--json', '--limit', String(limit)];
    let child;
    try {
      child = spawn(process.execPath, args, {
        cwd: REPO_ROOT,
        env: {
          ...process.env,
          OBSIDIAN_VAULT_PATH: vaultRoot,
          // Force the in-process search path: the named-pipe query service is a
          // Windows-only optimisation and irrelevant (and risky) in a demo. The
          // background watcher is equally out of scope for a demo vault.
          BMD_SERVE_DISABLED: '1',
          BMD_WATCH_DISABLED: '1',
        },
        windowsHide: true,
      });
    } catch (error) {
      resolve({ ok: false, error: `failed to spawn CLI: ${String(error)}` });
      return;
    }

    let stdout = '';
    let stderr = '';
    let settled = false;
    const finish = (value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(value);
    };

    const timer = setTimeout(() => {
      try {
        child.kill();
      } catch {
        /* ignore */
      }
      finish({ ok: false, error: `CLI timed out after ${CLI_TIMEOUT_MS} ms` });
    }, CLI_TIMEOUT_MS);

    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (chunk) => {
      stdout += chunk;
    });
    child.stderr.on('data', (chunk) => {
      stderr += chunk;
    });

    child.on('error', (error) => finish({ ok: false, error: `CLI error: ${String(error)}` }));

    child.on('close', (code) => {
      const trimmed = stdout.trim();
      // Exit 1 = "no matches" in the CLI contract; with --json that is a valid
      // empty array (or empty stdout). Treat parseable JSON as success.
      let parsed;
      try {
        parsed = trimmed === '' ? [] : JSON.parse(trimmed);
      } catch {
        parsed = undefined;
      }
      if (Array.isArray(parsed)) {
        finish({ ok: true, results: parsed });
        return;
      }
      const detail = stderr.slice(0, STDERR_EXCERPT) || trimmed.slice(0, STDERR_EXCERPT);
      const suffix = detail ? `: ${detail}` : '';
      finish({ ok: false, error: `CLI exited with code ${String(code)}${suffix}` });
    });
  });
}

function projectFields(results) {
  return results.map((row) => {
    const out = {};
    for (const field of KEPT_FIELDS) {
      if (row[field] !== undefined) out[field] = row[field];
    }
    return out;
  });
}

// ---------------------------------------------------------------------------
// Response helpers
// ---------------------------------------------------------------------------
function sendJson(res, status, payload, extraHeaders = {}) {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    ...extraHeaders,
  });
  res.end(body);
}

const STATIC = {
  '/': { file: 'index.html', type: 'text/html; charset=utf-8' },
  '/index.html': { file: 'index.html', type: 'text/html; charset=utf-8' },
  '/app.js': { file: 'app.js', type: 'text/javascript; charset=utf-8' },
  '/style.css': { file: 'style.css', type: 'text/css; charset=utf-8' },
};

async function sendStatic(res, entry) {
  try {
    const body = await readFile(path.join(PUBLIC_DIR, entry.file));
    res.writeHead(200, {
      'Content-Type': entry.type,
      'Cache-Control': 'no-cache',
    });
    res.end(body);
  } catch (error) {
    sendJson(res, 500, { error: `cannot read static file: ${entry.file}`, detail: String(error) });
  }
}

// ---------------------------------------------------------------------------
// Request handling
// ---------------------------------------------------------------------------
async function handleSearch(res, url) {
  const rawQ = url.searchParams.get('q');
  const q = rawQ === null ? '' : rawQ.trim();
  if (q === '' || q.length > MAX_QUERY_LEN) {
    sendJson(res, 400, {
      error:
        q === ''
          ? 'query parameter "q" is required and must be non-empty'
          : `query parameter "q" must be at most ${MAX_QUERY_LEN} characters`,
    });
    return;
  }

  const rawLimit = url.searchParams.get('limit');
  let limit = DEFAULT_LIMIT;
  if (rawLimit !== null && rawLimit !== '') {
    if (!/^\d+$/.test(rawLimit)) {
      sendJson(res, 400, { error: 'limit must be an integer between 1 and 50' });
      return;
    }
    limit = Number(rawLimit);
    if (limit < MIN_LIMIT || limit > MAX_LIMIT) {
      sendJson(res, 400, { error: 'limit must be an integer between 1 and 50' });
      return;
    }
  }

  await acquireSlot();
  try {
    const outcome = await runCliSearch(q, limit);
    if (!outcome.ok) {
      sendJson(res, 502, { error: outcome.error });
      return;
    }
    const results = projectFields(outcome.results);
    sendJson(res, 200, results, {
      'X-Bmd-Trimmed-Fields': KEPT_FIELDS.join(','),
      'X-Bmd-Corpus': vaultRoot,
    });
  } finally {
    releaseSlot();
  }
}

const server = createServer((req, res) => {
  Promise.resolve()
    .then(async () => {
      const url = new URL(req.url ?? '/', `http://${req.headers.host ?? 'localhost'}`);

      if (req.method !== 'GET' && req.method !== 'HEAD') {
        sendJson(res, 405, { error: 'method not allowed' });
        return;
      }

      if (url.pathname === '/healthz') {
        sendJson(res, 200, { ok: true, corpus: vaultRoot });
        return;
      }

      if (url.pathname === '/search') {
        await handleSearch(res, url);
        return;
      }

      const staticEntry = STATIC[url.pathname];
      if (staticEntry) {
        await sendStatic(res, staticEntry);
        return;
      }

      sendJson(res, 404, { error: 'not found', path: url.pathname });
    })
    .catch((error) => {
      sendJson(res, 500, { error: 'internal error', detail: String(error) });
    });
});

server.listen(PORT, () => {
  process.stdout.write(`[demo] bmd demo listening on http://localhost:${PORT}\n`);
  process.stdout.write(`[demo] corpus: ${vaultRoot}\n`);
  process.stdout.write(`[demo] cli:    ${CLI_PATH}\n`);
});

function shutdown(signal) {
  process.stdout.write(`[demo] ${signal} received, shutting down\n`);
  server.close(() => process.exit(0));
}
process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));
