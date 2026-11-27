const FULL_CLI_COMMANDS = new Set([
  'reindex',
  'status',
  'read',
  'watch',
  'outline',
  'find',
  'grep',
  'projects',
  'types',
  'report',
  'project',
]);
const ROOT_OPTIONS_WITH_VALUE = new Set(['--db']);

/** The word commander would treat as the sub-command: first token after root options. */
function commandWord(argv: readonly string[]): string | undefined {
  for (let index = 0; index < argv.length; index++) {
    const arg = argv[index]!;
    if (ROOT_OPTIONS_WITH_VALUE.has(arg)) {
      index++;
      continue;
    }
    if (arg.startsWith('-')) continue;
    return arg;
  }
  return undefined;
}

/**
 * Decide whether this invocation can use the light program (search and serve
 * only) or needs the full CLI. Bare usage and help must list every command, so
 * they stay on the full CLI; the default search command takes bare query words.
 */
function needsFullCli(argv: readonly string[]): boolean {
  if (argv.length === 0) return true;
  if (argv.includes('--help') || argv.includes('-h')) return true;
  const command = commandWord(argv);
  if (command === undefined) return false;
  return FULL_CLI_COMMANDS.has(command);
}

/**
 * Run the CLI. A served query must not load indexing, inference or storage code,
 * so the light program is tried first; everything else falls through to the full
 * CLI, which registers every command.
 */
export async function parseAsync(argv: readonly string[]): Promise<void> {
  if (needsFullCli(argv.slice(2))) {
    await import('./cli.js');
    return;
  }
  const { createSearchProgram } = await import('./search-cli.js');
  await createSearchProgram()
    .parseAsync(argv)
    .catch((err: unknown) => {
      // Same tail contract as the full CLI: an action failure is an error, not a crash.
      console.error('Error:', err instanceof Error ? err.message : String(err));
      process.exit(2);
    });
}
