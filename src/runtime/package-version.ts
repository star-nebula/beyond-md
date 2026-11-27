import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * Read the package version from the nearest package.json above this module.
 * The depth differs between the compiled layout (dist/src/) and running the
 * sources directly (src/), so the file is located rather than assumed.
 */
export function readPackageVersion(): string {
  let dir = path.dirname(fileURLToPath(import.meta.url));
  while (true) {
    const candidate = path.join(dir, 'package.json');
    if (existsSync(candidate)) {
      return (JSON.parse(readFileSync(candidate, 'utf-8')) as { version: string }).version;
    }
    const parent = path.dirname(dir);
    if (parent === dir) throw new Error('Could not locate package.json for the CLI version');
    dir = parent;
  }
}
