#!/usr/bin/env node
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import path from 'node:path';
import { assertEvalQuality } from '../eval/quality.ts';
import { isIndexableSource } from '../src/content/source-formats.ts';
import { createIgnorePolicy } from '../src/vault/ignore.ts';
import { localModelEnv, runNpm } from './run-command.mjs';

// Single source for the corpus location: the same argument goes to `--vault`
// and is resolved once for the note count.
const VAULT_ARG = 'fixtures/obsidian-help/dataset';
const VAULT = path.resolve(VAULT_ARG);

// Count what the indexer will actually store: the same extension gate
// (`isIndexableSource`) and the same ignore policy, with no user patterns and no
// `.gitignore` layer, matching the env this gate hands to `eval` below.
function countIndexableNotes(vaultPath) {
  const policy = createIgnorePolicy({
    vaultPath,
    ignorePatterns: [],
    includePatterns: [],
    respectGitignore: false,
  });
  let count = 0;
  const walk = (dir) => {
    for (const entry of readdirSync(dir, { withFileTypes: true, encoding: 'utf-8' })) {
      const full = path.join(dir, entry.name);
      const rel = path.relative(vaultPath, full).split(path.sep).join('/');
      if (entry.isDirectory()) {
        if (!policy.isIgnored(`${rel}/`)) walk(full);
      } else if (entry.isFile() && isIndexableSource(rel) && !policy.isIgnored(rel)) {
        count += 1;
      }
    }
  };
  walk(vaultPath);
  return count;
}

const env = localModelEnv();
// Evaluation selects the entire pinned corpus, independently of personal vault settings.
// Keep this policy local to the quality gate; runtime commands retain user filters.
for (const name of Object.keys(env)) {
  if (name.startsWith('OBSIDIAN_')) delete env[name];
}
env.OBSIDIAN_INCLUDE_PATTERNS = '';
env.OBSIDIAN_IGNORE_PATTERNS = '';
env.OBSIDIAN_RESPECT_GITIGNORE = 'false';
const modes = [false, true].map((rerank) => ({
  rerank,
  output: `eval/results/.tmp-quality-${rerank ? 'rerank' : 'no-rerank'}.json`,
}));
try {
  mkdirSync('eval/results', { recursive: true });
  for (const { output } of modes) rmSync(output, { force: true });
  process.exitCode = runNpm(['run', 'eval:prepare-obsidian-help'], { env });
  if (process.exitCode === 0) {
    if (!existsSync(VAULT)) {
      throw new Error(`[eval:quality] corpus not found at ${VAULT}`);
    }
    const expectedNoteCount = countIndexableNotes(VAULT);
    for (const { rerank, output } of modes) {
      const status = runNpm(
        [
          'run',
          'eval',
          '--',
          '--vault',
          VAULT_ARG,
          '--output',
          output,
          ...(rerank ? ['--rerank'] : []),
        ],
        { env },
      );
      if (status !== 0) {
        process.exitCode = status;
        break;
      }
      const result = JSON.parse(readFileSync(output, 'utf8'));
      const meta = result.meta;
      console.log(
        `[eval:quality] expected notes = ${expectedNoteCount}, actual = ${meta.note_count}`,
      );
      if (
        meta.rerank !== rerank ||
        meta.model !== env.LOCAL_EMBEDDING_MODEL ||
        meta.rerank_model !== (rerank ? env.RERANKER_MODEL : null) ||
        meta.note_count !== expectedNoteCount ||
        meta.golden_set_size !== 58 ||
        meta.k !== 10
      ) {
        throw new Error(`Unexpected evaluation metadata in ${output}`);
      }
      const verdict = assertEvalQuality(result);
      console.log(
        verdict.verified
          ? `[eval:quality] ${output}: floors passed`
          : `[eval:quality] ${output}: quality not judged (rerank did not run)`,
      );
    }
  }
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
