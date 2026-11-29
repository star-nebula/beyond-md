import { existsSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

/**
 * Guard for tests that need a real model from the shared Hugging Face cache.
 *
 * The cache (`~/.cache/huggingface`) is read-only input shared by every test
 * process: this helper never downloads, creates directories, or touches file
 * permissions. A half-written cache is how BMD-18 produced an all-zero rerank
 * that looked like a pass, so a missing model is surfaced, never papered over.
 *
 * Outcomes:
 * - cache present  -> returns the model directory;
 * - missing + BMD_REQUIRE_MODEL=1 -> throws (a local run that demands real models);
 * - missing + unset (e.g. CI) -> prints a skip line and returns null, so the
 *   caller can `describe.skipIf(...)` instead of failing on an absent cache.
 */
export function requireCachedModel(modelId: string): string | null {
  const dir = path.join(os.homedir(), '.cache', 'huggingface', modelId);
  if (existsSync(dir)) return dir;

  const message =
    `[test] model cache missing: ${modelId} (expected ${dir}); ` + 'tests never download models';
  if (process.env.BMD_REQUIRE_MODEL === '1') {
    throw new Error(`${message}. BMD_REQUIRE_MODEL=1 requires the cache to be present.`);
  }
  process.stderr.write(
    `${message}. Skipping. Set BMD_REQUIRE_MODEL=1 to fail instead of skipping.\n`,
  );
  return null;
}
