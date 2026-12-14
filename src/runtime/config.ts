import path from 'node:path';
import { resolveBmdDir } from './bmd-dir.js';
import { readVaultSettings } from './vault-settings.js';

export const DEFAULT_RERANKER_MODEL = 'onnx-community/gte-multilingual-reranker-base';

export const config = {
  get obsidianPrefix(): string {
    return process.env.OBSIDIAN_PREFIX ?? '';
  },
  get vaultPath(): string {
    const v = process.env.OBSIDIAN_VAULT_PATH;
    if (!v) throw new Error('OBSIDIAN_VAULT_PATH environment variable is required');
    return v;
  },
  get ignorePatterns(): string[] {
    const base = (
      process.env.OBSIDIAN_IGNORE_PATTERNS ??
      '.obsidian/**,.trash/**,.raw_sessions/**,.sync_temp_dir/**,**/__pycache__/**,*.canvas,.bmd.db*'
    )
      .split(',')
      .map((p) => p.trim())
      .filter(Boolean);
    return [...new Set(base)];
  },
  /** Types the user turned off in `.bmd.db-settings.json`. */
  get disabledTypes(): string[] {
    return readVaultSettings(this.vaultPath).disabledTypes;
  },
  get includePatterns(): string[] {
    return (process.env.OBSIDIAN_INCLUDE_PATTERNS ?? '')
      .split(',')
      .map((p) => p.trim())
      .filter(Boolean);
  },
  get contentIgnorePatternsRaw(): string | undefined {
    return process.env.OBSIDIAN_CONTENT_IGNORE_PATTERNS;
  },
  get respectGitignore(): boolean {
    const raw = process.env.OBSIDIAN_RESPECT_GITIGNORE?.trim().toLowerCase();
    return raw !== 'false' && raw !== '0' && raw !== 'no';
  },
  get apiKey(): string | undefined {
    return process.env.OPENAI_API_KEY;
  },
  get apiBaseUrl(): string {
    return process.env.OPENAI_BASE_URL ?? 'https://api.openai.com/v1';
  },
  get apiModel(): string {
    return process.env.OPENAI_EMBEDDING_MODEL ?? 'text-embedding-3-small';
  },
  get localModel(): string {
    return process.env.LOCAL_EMBEDDING_MODEL ?? 'Xenova/multilingual-e5-small';
  },
  get rerankerModel(): string {
    return process.env.RERANKER_MODEL ?? DEFAULT_RERANKER_MODEL;
  },
  get chunkTokens(): number | undefined {
    const raw = process.env.OBSIDIAN_CHUNK_TOKENS?.trim();
    if (raw === undefined) return undefined;
    const value = Number(raw);
    if (!/^\d+$/.test(raw) || !Number.isSafeInteger(value) || value <= 0) {
      throw new Error('OBSIDIAN_CHUNK_TOKENS must be a positive integer. Correct or unset it.');
    }
    return value;
  },
  /** Directory holding the index artefacts, or undefined for the legacy vault-root layout. */
  get bmdDir(): string | undefined {
    return resolveBmdDir(this.vaultPath);
  },
  get dbPath(): string {
    const vault = this.vaultPath;
    const dir = resolveBmdDir(vault);
    return dir ? path.join(dir, '.bmd.db') : path.join(vault, '.bmd.db');
  },
  // internal defaults
  chunkContextFallback: 512,
  chunkOverlap: 64,
  chunkMinLength: 50,
  chunkHeadingLevel: 0,
  batchSize: 10,
  debounce: 2_000,
};
