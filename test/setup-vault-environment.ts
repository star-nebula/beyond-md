// Each fixture chooses its vault and indexing settings after this setup runs.
// Clear every spelling because Windows environment names are case-insensitive.
// Fixture vaults are deleted in afterAll; a resident query service would hold
// their database open, so the suite never auto-starts one. test/serve-cli.test.ts
// opts back in explicitly for its own vault.
process.env.BMD_SERVE_DISABLED = '1';
for (const name of Object.keys(process.env)) {
  if (name.toUpperCase().startsWith('OBSIDIAN_')) delete process.env[name];
}
