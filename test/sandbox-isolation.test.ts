import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { beforeAll, describe, it } from 'vitest';
import { sandboxDir, sandboxRoot } from './helpers/sandbox.js';

/**
 * Two processes, two vaults, two service identities.
 *
 * `config.dbPath` comes from `OBSIDIAN_VAULT_PATH`, and `serveEndpoint()` plus
 * the serve state file come from `config.dbPath` (src/runtime/serve-state.ts).
 * This test runs the derivation in two real processes and asserts the four
 * values differ, so the "one worker, one vault" guarantee is checked by the
 * processes themselves instead of by string building in one of them.
 */

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const CONFIG_URL = new URL('../src/runtime/config.ts', import.meta.url).href;
const SERVE_STATE_URL = new URL('../src/runtime/serve-state.ts', import.meta.url).href;
const SANDBOX_URL = new URL('./helpers/sandbox.ts', import.meta.url).href;

interface Identity {
  root: string;
  vault: string;
  dbPath: string;
  endpoint: string;
  stateFile: string;
  stateFileExisted: boolean;
}

/** The serve state file is not exported by path; find the one this pid registered. */
function stateFileForPid(pid: number): string | undefined {
  const dir = path.join(os.tmpdir(), 'bmd-serve');
  if (!existsSync(dir)) return undefined;
  for (const name of readdirSync(dir)) {
    if (!name.endsWith('.json')) continue;
    const file = path.join(dir, name);
    try {
      const parsed = JSON.parse(readFileSync(file, 'utf8')) as { pid?: number };
      if (parsed.pid === pid) return file;
    } catch {
      // A concurrent register may still be writing; ignore and keep looking.
    }
  }
  return undefined;
}

/**
 * Where a path actually points, for comparing two spellings of one directory.
 *
 * The assertion below asks "is this vault inside the OS temp directory". Comparing
 * `path.resolve(...)` strings answers a different question - how the path was written - and one
 * directory has several spellings: macOS reports `/var/folders/...` whose realpath is
 * `/private/var/folders/...`, and Windows hands back 8.3 short names (`STARS~1`) and either case
 * for the same folder. That is why it failed on the macos and windows jobs while ubuntu stayed
 * green. So realpath both sides with the native variant, fold case on win32, and fall back to the
 * resolved path - flagged in the message - when realpath cannot answer, which is normal for a
 * sandbox root the child already removed on exit.
 */
function realLocation(target: string): { path: string; exact: boolean } {
  try {
    return { path: realpathSync.native(target), exact: true };
  } catch {
    return { path: path.resolve(target), exact: false };
  }
}

/** Is `target` inside the OS temp directory, judged by real location rather than spelling. */
function tempDirReport(target: string): { inside: boolean; detail: string } {
  const fold = (value: string): string =>
    process.platform === 'win32' ? value.toLowerCase() : value;
  const root = realLocation(os.tmpdir());
  const actual = realLocation(target);
  const rootWithSep = fold(root.path.endsWith(path.sep) ? root.path : root.path + path.sep);
  const inside = fold(actual.path) === fold(root.path) || fold(actual.path).startsWith(rootWithSep);
  const inexact = [root.exact ? '' : 'temp root', actual.exact ? '' : 'target'].filter(
    (entry) => entry !== '',
  );
  const caveat =
    inexact.length === 0
      ? ''
      : ` (realpath unavailable for the ${inexact.join(' and ')}; compared resolved)`;
  const detail = `${actual.path} vs temp root ${root.path}${caveat}`;
  return { inside, detail };
}

const parentVault = sandboxDir('isolation-parent-');
process.env.OBSIDIAN_VAULT_PATH = parentVault;
writeFileSync(path.join(parentVault, 'parent-marker.txt'), 'parent', 'utf8');

const { config } = await import('../src/runtime/config.js');
const { registerServe, serveEndpoint, unregisterServe } =
  await import('../src/runtime/serve-state.js');

function selfIdentity(): Identity {
  const endpoint = serveEndpoint();
  registerServe(endpoint);
  const stateFile = stateFileForPid(process.pid);
  assert.ok(stateFile, 'the serve state file registered by this process must exist');
  const stateFileExisted = existsSync(stateFile);
  unregisterServe(true);
  return {
    root: sandboxRoot(),
    vault: process.env.OBSIDIAN_VAULT_PATH ?? '',
    dbPath: config.dbPath,
    endpoint,
    stateFile,
    stateFileExisted,
  };
}

const CHILD_SCRIPT = `
const sandbox = await import(${JSON.stringify(SANDBOX_URL)});
const fs = await import('node:fs');
const os = await import('node:os');
const path = await import('node:path');
const vault = sandbox.sandboxDir('isolation-child-');
process.env.OBSIDIAN_VAULT_PATH = vault;
fs.writeFileSync(path.join(vault, 'child-marker.txt'), 'child');
const { config } = await import(${JSON.stringify(CONFIG_URL)});
const { registerServe, serveEndpoint, unregisterServe } = await import(${JSON.stringify(SERVE_STATE_URL)});
const endpoint = serveEndpoint();
registerServe(endpoint);
const dir = path.join(os.tmpdir(), 'bmd-serve');
let stateFile;
for (const name of fs.readdirSync(dir)) {
  if (!name.endsWith('.json')) continue;
  try {
    const parsed = JSON.parse(fs.readFileSync(path.join(dir, name), 'utf8'));
    if (parsed.pid === process.pid) stateFile = path.join(dir, name);
  } catch {}
}
const stateFileExisted = Boolean(stateFile) && fs.existsSync(stateFile);
const entries = fs.readdirSync(vault);
const parentMarkerVisible = fs.existsSync(path.join(vault, 'parent-marker.txt'));
unregisterServe(true);
console.log(JSON.stringify({
  root: sandbox.sandboxRoot(),
  vault,
  dbPath: config.dbPath,
  endpoint,
  stateFile,
  stateFileExisted,
  vaultExists: fs.existsSync(vault),
  entries,
  parentMarkerVisible,
}));
`;

const childEnv: NodeJS.ProcessEnv = { ...process.env, OBSIDIAN_VAULT_PATH: '' };
delete childEnv.OHS_SANDBOX_ROOT;

type ChildIdentity = Identity & {
  vaultExists: boolean;
  entries: string[];
  parentMarkerVisible: boolean;
};

let parent!: Identity;
let child!: ChildIdentity;

describe('per-process sandbox isolation', () => {
  beforeAll(() => {
    parent = selfIdentity();
    const result = spawnSync(
      process.execPath,
      ['--import', 'tsx', '--input-type=module', '-e', CHILD_SCRIPT],
      { cwd: ROOT, env: childEnv, encoding: 'utf8', timeout: 120_000 },
    );
    assert.equal(result.status, 0, `child process failed:\n${result.stderr}`);
    const childLine = (result.stdout ?? '')
      .split(/\r?\n/)
      .reverse()
      .find((line) => line.trim().startsWith('{'));
    assert.ok(childLine, `child did not print an identity line:\n${result.stdout}`);
    child = JSON.parse(childLine) as ChildIdentity;
    // Raw identities for the run log, one line per process.
    process.stdout.write(`[sandbox-isolation] parent ${JSON.stringify(parent)}\n`);
    process.stdout.write(`[sandbox-isolation] child  ${JSON.stringify(child)}\n`);
  });

  it('gives each process a different sandbox root and vault', () => {
    assert.notEqual(child.root, parent.root);
    assert.notEqual(child.vault, parent.vault);
    assert.ok(child.vaultExists, 'the child vault must exist on disk');
    assert.ok(existsSync(parent.vault), 'the parent vault must exist on disk');
  });

  it('derives a different index, service endpoint, and state file per vault', () => {
    assert.notEqual(child.dbPath, parent.dbPath);
    assert.notEqual(child.endpoint, parent.endpoint);
    assert.notEqual(child.stateFile, parent.stateFile);
    assert.ok(parent.stateFileExisted, 'the parent serve state file must exist while registered');
    assert.ok(child.stateFileExisted, 'the child serve state file must exist while registered');
  });

  it('places both vaults under the system temp directory', () => {
    for (const [label, vault] of [
      ['parent', parent.vault],
      ['child', child.vault],
    ] as const) {
      const report = tempDirReport(vault);
      assert.ok(report.inside, `${label} vault escaped the temp directory: ${report.detail}`);
    }
  });

  it('never lets one process read the other vault', () => {
    // The child listed its own vault before exiting: only its marker is there.
    assert.ok(child.entries.includes('child-marker.txt'), JSON.stringify(child.entries));
    assert.equal(child.parentMarkerVisible, false, "the child must not see the parent's marker");
    assert.equal(existsSync(path.join(parent.vault, 'child-marker.txt')), false);
    assert.equal(existsSync(path.join(parent.vault, '.bmd.db')), false);
    // The child's exit handler removed its whole sandbox root.
    assert.equal(existsSync(child.vault), false, 'the child vault must be cleaned up at exit');
  });
});
