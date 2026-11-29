import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, afterEach, describe, it, vi } from 'vitest';
import { waitUntil } from './helpers/wait';

// Mock chokidar before importing indexer
vi.mock('chokidar', () => ({
  watch: vi.fn().mockReturnValue({
    close: vi.fn().mockResolvedValue(undefined),
    on: vi.fn().mockReturnThis(),
  }),
}));

const vaultDir = mkdtempSync(path.join(tmpdir(), 'ohs-watcher-test-'));
const previousVault = process.env.OBSIDIAN_VAULT_PATH;
process.env.OBSIDIAN_VAULT_PATH = vaultDir;
let storage: typeof import('../src/storage/db.js');
let watcher: import('../src/indexing/indexer.js').WatcherHandle | undefined;

describe('watcher error resilience', () => {
  afterEach(async () => {
    await watcher?.close();
    storage?.closeDb();
    vi.restoreAllMocks();
    vi.doUnmock('../src/storage/db.js');
    vi.resetModules();
  });
  afterAll(() => {
    rmSync(vaultDir, { recursive: true, force: true });
    if (previousVault === undefined) delete process.env.OBSIDIAN_VAULT_PATH;
    else process.env.OBSIDIAN_VAULT_PATH = previousVault;
  });

  it('watcher unlink swallows deleteNote errors without crashing', async () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});

    // Scoped mock: temporarily replace deleteNote so we can observe the
    // unlink handler's try/catch without leaking the mock to other test
    // files (vitest runs with isolate: false).
    vi.doMock('../src/storage/db.js', async (importOriginal) => {
      const mod = await importOriginal<typeof import('../src/storage/db.js')>();
      return {
        ...mod,
        deleteNote: vi.fn(() => {
          throw new Error('FK constraint');
        }),
      };
    });
    vi.resetModules();
    storage = await import('../src/storage/db.js');
    storage.openDb();
    const { startWatcher } = await import('./helpers/owned-indexer');

    watcher = startWatcher(512);

    const chokidar = await import('chokidar');
    const watchMock = chokidar.watch as ReturnType<typeof vi.fn>;
    await waitUntil(() => watchMock.mock.calls.length > 0, { label: 'chokidar.watch called' });
    // eslint-disable-next-line @typescript-eslint/no-unsafe-assignment
    const watcherInstance = watchMock.mock.results.at(-1)?.value;
    assert.ok(watcherInstance, 'watcher instance should exist');

    // eslint-disable-next-line @typescript-eslint/no-unsafe-member-access
    const eventHandlers = watcherInstance.on.mock.calls as unknown[][];
    const unlinkCall = eventHandlers.find((c: unknown[]) => c[0] === 'unlink');
    assert.ok(unlinkCall, 'unlink handler should be registered');

    const unlinkHandler = unlinkCall[1] as (p: string) => void;

    assert.doesNotThrow(() => {
      unlinkHandler(path.join(vaultDir, 'nonexistent.md'));
    });

    const { deleteNote } = await import('../src/storage/db.js');
    const deleteNoteMock = vi.mocked(deleteNote);
    await waitUntil(() => deleteNoteMock.mock.calls.length === 1, {
      label: 'deleteNote called once',
    });
    assert.equal(deleteNoteMock.mock.calls.length, 1, 'deleteNote should have been called');
    assert.ok(
      warnSpy.mock.calls.some((c) => String(c[0]).includes('[watcher] unlink error')),
      'error should be logged to console.warn',
    );
  });
});
