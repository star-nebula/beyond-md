import { openIndexDatabase } from '../indexing/index-service.js';
import { activeModelName, primeEmbeddingDim } from '../inference/embedder.js';
import { applyDbConfigDefaults, getStoredEmbeddingDim, getStoredModel } from '../storage/db.js';

/**
 * Open the index read path and prime the embedding dimension. Both the CLI and
 * the local query service use this, so their startup diagnostics cannot differ.
 */
export async function initSearchRuntime(): Promise<void> {
  await openIndexDatabase();
  applyDbConfigDefaults();
  const modelName = activeModelName();
  const stored = getStoredModel();
  if (stored && stored !== modelName) {
    process.stderr.write(
      `[warn] Embedding model mismatch: DB has "${stored}", current env has "${modelName}". Restore the recorded model or use full reindex --force.\n`,
    );
  }
  const dimension = getStoredEmbeddingDim();
  if (dimension !== null) primeEmbeddingDim(dimension);
}
