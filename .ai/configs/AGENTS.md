# Project guide

This npm package searches local Obsidian vaults through CLI, JSON-lines IPC, and MCP.
Read `ARCHITECTURE.md` before changing module boundaries. Put new code in its owning
source directory; architecture tests enforce dependency direction.

Use npm and the committed lockfile. `npm install` prepares dependencies, hooks,
agent symlinks, skills, and a checkout-local CodeGraph index.

After changes, run:

```bash
npm run format
npm run verify:task
```

Before a PR or push, run `npm run verify`, including for documentation changes.
Compare ranking before and after changes to retrieval, models, chunking, or indexing.
Never lower quality floors or coverage thresholds to make a change pass.
See `CONTRIBUTING.md` for commands and the verification skill for targeted checks.

Preserve CLI/MCP contracts, NFD paths, native recovery, FTS trigger ownership, and
test module isolation. Keep secrets, `docs/`, `.superpowers/`, and generated agent
files out of commits. Leave `obsidian-plugin` alone unless requested.

Use checkout-local CodeGraph before broad source searches; fall back to file reads
and `rg` when needed. Run it through `node .ai/codegraph.mjs` with this checkout's
absolute path. Read relevant skills in `.ai/skills`; user instructions and the
current tool schema take priority. Release only on an explicit request.

## Implementation conventions

1. **Stack and versions**: TypeScript + ESM; Node `^22.22.0 || >=23.6.0`
   (devEngines runtime `^22.22.2 || >=23.6.0`, `onFail: error`), npm `12.2.0`
   (devEngines-enforced). Develop on Node 22.23.3 / npm 12.2.0 (`CONTRIBUTING.md`).
   Tests run on vitest; storage is better-sqlite3; inference uses onnxruntime-node.
2. **Layout and naming**: put new files in the `ARCHITECTURE.md` source-map directory
   that owns the behavior (
   `transports/ search/ indexing/ content/ inference/ storage/ vault/ contracts/ runtime/`);
   dependency direction is enforced by
   `test/architecture-boundaries.test.ts`. Files are kebab-case, exported functions
   camelCase, types/classes PascalCase. Errors are `XxxError extends Error` classes
   owned by the behavior module (e.g. `IndexInitializationBusyError` at
   `src/storage/db.ts:534`, `AmbiguousNotePathError` at `src/search/searcher.ts:87`).
3. **Errors and logging**: CLI-facing output goes through `process.stderr.write`
   (see `src/transports/cli.ts:85`); library code outside `src/transports/` must not
   `console.log`. Failures must stay observable and preserve the last valid index.
   Do not swallow exceptions or mask them with empty `catch {}`.
4. **Tests**: use vitest. Temp directories come from `test/helpers/sandbox.ts`
   (`sandboxDir(prefix)` / `sandboxRoot()`) with cleanup through the same helpers —
   no bare `rmSync`. Keep tests isolated from vault-bound modules (module-isolation
   setup). `npm run verify:task` is the minimal pre-commit check; `npm run verify`
   is the full gate. Never lower quality floors or coverage thresholds to go green.
5. **Forbidden**: `@typescript-eslint/no-explicit-any: error` (`eslint.config.js:45`)
   — no `as any` bypasses; no skipping/deleting tests or `.skip`; no new runtime
   dependency without a stated reason and size impact (23 in `dependencies`); no
   `--no-verify`; no editing `eslint.config.js` `ignores` to turn red green; leave
   `obsidian-plugin` alone unless a task names it.
