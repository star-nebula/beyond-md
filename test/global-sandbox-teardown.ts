import { installRunCleanup, sweepRunSandboxes } from './helpers/sandbox.js';

/**
 * Vitest global setup/teardown (runs in the runner process).
 *
 * A test worker's own exit handler cannot be relied on: the runner stops workers
 * with a hard kill on Windows. The runner records every worker root in a manifest
 * (see helpers/sandbox.ts), removes what it can at teardown, and retries at exit —
 * after the pool is closed, when the directories are no longer locked.
 */
export function setup(): void {
  installRunCleanup();
}

export function teardown(): void {
  sweepRunSandboxes();
}
