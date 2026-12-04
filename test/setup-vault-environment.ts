import { sandboxXdg } from './helpers/sandbox.js';

// Each fixture chooses its vault and indexing settings after this setup runs.
// Clear every spelling because Windows environment names are case-insensitive.
// Fixture vaults are deleted in afterAll; a resident query service would hold
// their database open, and a background watcher would race the fixtures with
// its own indexing, so the suite never auto-starts either. Tests that exercise
// those daemons opt back in explicitly (see test/serve-cli.test.ts and
// test/watcher-autostart.test.ts).
process.env.BMD_SERVE_DISABLED = '1';
process.env.BMD_WATCH_DISABLED = '1';
for (const name of Object.keys(process.env)) {
  if (name.toUpperCase().startsWith('OBSIDIAN_')) delete process.env[name];
}
// Native auto-heal markers and local state live under XDG_CACHE_HOME; give each
// test process its own copy so parallel lanes never inherit one another's state.
// The Hugging Face model cache does not read this variable (it is pinned to
// ~/.cache/huggingface in src/inference), so this cannot trigger a download.
process.env.XDG_CACHE_HOME = sandboxXdg();
