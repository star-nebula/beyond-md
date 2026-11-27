/**
 * Focused tests for the local query service plumbing that does not need a vault:
 * the state record, endpoint derivation, and the wire framing. The end-to-end
 * process behaviour (auto-start, fallback, idle exit) lives in
 * test/serve-cli.test.ts against the compiled CLI.
 */
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, it, vi } from 'vitest';

const roots: string[] = [];
function stateDir(): string {
  const dir = mkdtempSync(path.join(tmpdir(), 'bmd-serve-unit-'));
  roots.push(dir);
  return dir;
}
afterEach(() => {
  roots.splice(0).forEach((dir) => rmSync(dir, { recursive: true, force: true }));
  vi.unstubAllEnvs();
  vi.resetModules();
});

async function loaded() {
  const state = await import('../src/runtime/serve-state.js');
  const wire = await import('../src/transports/serve-wire.js');
  return { state, wire };
}

describe('serve state', () => {
  it('derives a Windows named pipe, never a TCP address', async () => {
    vi.stubEnv('OBSIDIAN_VAULT_PATH', stateDir());
    const { state } = await loaded();
    assert.equal(
      process.platform === 'win32',
      state.serveEndpoint().startsWith('\\\\.\\pipe\\bmd-'),
    );
    assert.ok(!state.serveEndpoint().includes(':' + '0'), 'endpoint must not encode a port');
  });

  it('gives each vault its own endpoint', async () => {
    const first = stateDir();
    const second = stateDir();
    vi.stubEnv('OBSIDIAN_VAULT_PATH', first);
    const endpointA = (await loaded()).state.serveEndpoint();
    vi.stubEnv('OBSIDIAN_VAULT_PATH', second);
    const endpointB = (await loaded()).state.serveEndpoint();
    assert.notEqual(endpointA, endpointB);
  });

  it('reports not running when there is no record', async () => {
    vi.stubEnv('OBSIDIAN_VAULT_PATH', stateDir());
    const { state } = await loaded();
    assert.deepEqual(state.readServeStatus(), { running: false });
  });

  it('registers the running pid and forgets it once unregistered', async () => {
    vi.stubEnv('OBSIDIAN_VAULT_PATH', stateDir());
    const { state } = await loaded();
    state.registerServe(state.serveEndpoint());
    const running = state.readServeStatus();
    assert.equal(running.running, true);
    assert.equal(running.pid, process.pid);
    state.unregisterServe();
    assert.deepEqual(state.readServeStatus(), { running: false });
  });

  it('defaults to a 30 minute idle timeout and accepts seconds for tests', async () => {
    const { state } = await loaded();
    vi.stubEnv('BMD_SERVE_IDLE_SECONDS', '');
    assert.equal(state.serveIdleTimeoutMs(), 30 * 60_000);
    vi.stubEnv('BMD_SERVE_IDLE_SECONDS', '2');
    assert.equal(state.serveIdleTimeoutMs(), 2_000);
    vi.stubEnv('BMD_SERVE_IDLE_SECONDS', '0');
    assert.equal(state.serveIdleTimeoutMs(), 30 * 60_000);
  });
});

describe('serve wire', () => {
  it('round-trips a request as one newline-terminated frame', async () => {
    const { wire } = await loaded();
    const invocation = { input: 'RRF 融合排名', options: { mode: 'hybrid' as const, limit: 3 } };
    const frame = wire.encodeRequest('req-1', invocation);
    assert.equal(frame.endsWith('\n'), true);
    assert.equal(frame.split('\n').length, 2);
    const parsed = JSON.parse(frame) as { invocation: unknown };
    assert.deepEqual(parsed.invocation, invocation);
  });

  it('rejects a response frame without an id or ok flag', async () => {
    const { wire } = await loaded();
    assert.throws(() => wire.parseResponse('{"results":[]}'), /Invalid response frame/);
  });

  it('decodes a success frame and an error frame', async () => {
    const { wire } = await loaded();
    const success = wire.parseResponse(
      '{"id":"r1","ok":true,"results":[],"diagnostics":["[warn] something\\n"]}',
    );
    assert.equal(success.ok, true);
    const failure = wire.parseResponse(
      '{"id":"r2","ok":false,"error":{"name":"Error","message":"boom"},"diagnostics":[]}',
    );
    assert.equal(failure.ok, false);
  });
});
