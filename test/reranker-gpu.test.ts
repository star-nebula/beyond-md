import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, it, vi } from 'vitest';
import { enableModelDownloadProgress } from '../src/inference/model-download-progress.js';
import { RerankerGpu } from '../src/inference/reranker-gpu.js';

const workerUrl = new URL('./fixtures/reranker-worker.ts', import.meta.url);

// This is a load-time startup/reclaim race, not a product defect: under machine load the
// forked tsx worker can take longer than the probe deadline to run its first line. The
// fixture writes its pid on that first line, so a missing pid file means the worker never
// started (spawn/load failure), never that the test read the pid file too early.
// pass the product's own default deadline (src/inference/reranker-gpu.ts:48 `?? 3000`), not a
// stricter one: a tighter test-side deadline lets the test fail before the product's own
// timeout can, which pins the probe deadline more tightly than the product ever will.
const PROBE_TIMEOUT_MS = 3_000; // probe deadline handed to the product (its default)
const CLOSE_FALLBACK_MS = 1_000; // src/inference/reranker-gpu.ts:87-90 SIGKILL/unref fallback
const STARTUP_MARGIN_MS = 1_250; // bounded allowance for the child to start under load
// probe 3000ms + startup margin 1250ms + close fallback 1000ms = 5250ms total budget.
const REAP_BUDGET_MS = PROBE_TIMEOUT_MS + STARTUP_MARGIN_MS + CLOSE_FALLBACK_MS;
const READY_POLL_INTERVAL_MS = 25;

/**
 * Bounded readiness wait: poll until the fixture's pid file appears, never unbounded.
 * On timeout the failure names the worker as the missing party and reports how long we
 * waited, so a spawn/load failure is not misread as a pid-file read race.
 */
async function waitForWorkerPid(pidFile: string, timeoutMs: number): Promise<number> {
  const started = performance.now();
  for (;;) {
    if (fs.existsSync(pidFile)) return Number(fs.readFileSync(pidFile, 'utf8'));
    const waited = performance.now() - started;
    if (waited >= timeoutMs) {
      throw new Error(
        `worker not ready: waited ${(waited / 1000).toFixed(2)}s (${waited.toFixed(0)}ms) ` +
          `of the ${timeoutMs}ms startup margin, ${path.basename(pidFile)} was never written ` +
          '(the worker did not start: spawn/load failure)',
      );
    }
    await new Promise((resolve) => setTimeout(resolve, READY_POLL_INTERVAL_MS));
  }
}

const expectedProbeFailure = new Map<string, RegExp>([
  ['crash', /^GPU worker exited$/],
  ['error', /^GPU probe failed$/],
  ['hang', /^GPU probe timed out$/],
]);

let directory: string;
beforeEach(() => {
  directory = fs.mkdtempSync(path.join(os.tmpdir(), 'ohs-worker-lifetime-'));
  vi.stubEnv('OHS_FIXTURE_PID_FILE', path.join(directory, 'pid'));
});
afterEach(() => {
  vi.unstubAllEnvs();
  fs.rmSync(directory, { recursive: true, force: true });
});
describe('isolated GPU worker', () => {
  it.each(['download-success', 'download-failure'])(
    'shows and clears child progress after %s',
    async (mode) => {
      const originalStderrTTY = process.stderr.isTTY;
      const originalStdoutTTY = process.stdout.isTTY;
      const chunks: string[] = [];
      const output = vi
        .spyOn(process.stderr, 'write')
        .mockImplementation((chunk: string | Uint8Array) => {
          chunks.push(String(chunk));
          return true;
        });
      process.stderr.isTTY = true;
      process.stdout.isTTY = true;
      enableModelDownloadProgress();
      const gpu = new RerankerGpu(mode, 256, { workerUrl });
      try {
        if (mode === 'download-success') await gpu.load();
        else
          await assert.rejects(gpu.load(), (error: unknown) => {
            assert.ok(error instanceof Error);
            assert.equal(error.message, 'GPU load failed');
            return true;
          });
        assert.match(chunks.join(''), /25%/);
        assert.equal(chunks.at(-1), '\r\x1b[2K');
      } finally {
        await gpu.close();
        process.stderr.isTTY = originalStderrTTY;
        process.stdout.isTTY = originalStdoutTTY;
        output.mockRestore();
      }
    },
  );
  it('reuses a worker for model loading and multiple requests', async () => {
    const gpu = new RerankerGpu('healthy', 256, { workerUrl });
    try {
      assert.equal(await gpu.probe(), true);
      await gpu.load();
      assert.deepEqual(
        await gpu.scoreAll('q', [
          { title: 'A', snippet: 'a' },
          { title: 'B', snippet: 'b' },
        ]),
        [2, -1],
      );
      assert.equal(await gpu.probe(), true);
    } finally {
      await gpu.close();
    }
  });

  it.each(['crash', 'error', 'hang'])(
    'rejects %s and reaps the worker within the deadline',
    async (mode) => {
      const pidFile = path.join(directory, 'pid');
      const gpu = new RerankerGpu(mode, 256, { workerUrl, probeTimeoutMs: PROBE_TIMEOUT_MS });
      const started = performance.now();
      try {
        // Handle the rejection immediately, then prove the worker really started before
        // judging it: a spawn/load failure must not pass as the product's own rejection.
        const probeOutcome = gpu.probe().then(
          () => null,
          (error: unknown) => error,
        );
        let pid: number;
        try {
          pid = await waitForWorkerPid(pidFile, STARTUP_MARGIN_MS);
        } catch (startupError) {
          const rejection = await probeOutcome;
          const reason = rejection instanceof Error ? rejection.message : String(rejection);
          throw new Error(`${(startupError as Error).message}; probe() rejected with "${reason}"`, {
            cause: startupError,
          });
        }
        const rejection = await probeOutcome;
        assert.ok(rejection instanceof Error, `probe(${mode}) must reject with an Error`);
        const expectedFailure = expectedProbeFailure.get(mode);
        assert.ok(expectedFailure, `no expected probe failure is defined for mode ${mode}`);
        assert.match(
          rejection.message,
          expectedFailure,
          `probe(${mode}) must reject with the product's own failure, not a startup failure`,
        );
        await gpu.close();
        const reapedIn = performance.now() - started;
        assert.ok(
          reapedIn < REAP_BUDGET_MS,
          `reaping took ${reapedIn.toFixed(0)}ms, over the ${REAP_BUDGET_MS}ms budget ` +
            `(probe ${PROBE_TIMEOUT_MS}ms + startup margin ${STARTUP_MARGIN_MS}ms + ` +
            `close fallback ${CLOSE_FALLBACK_MS}ms); a five-second blocked child must be terminated`,
        );
        assert.throws(
          () => process.kill(pid, 0),
          { code: 'ESRCH' },
          `worker pid ${pid} must be gone after close()`,
        );
      } finally {
        await gpu.close();
      }
    },
  );
});
