const GLOB_LITERAL = /[.+^${}()|[\]\\]/g;

/** `*` matches any run of characters within one path segment; `?` matches one. */
function globToRegex(glob: string): RegExp {
  const body = glob
    .split('*')
    .map((part) =>
      part
        .split('?')
        .map((chunk) => chunk.replace(GLOB_LITERAL, '\\$&'))
        .join('[^/]'),
    )
    .join('[^/]*');
  return new RegExp(`^${body}$`, 'i');
}

/**
 * A bare pattern is a substring search, matching the way people type a folder
 * name. An explicit glob keeps its own anchors, so `Rules/*` stays shallow.
 */
export function compilePathPattern(pattern: string): RegExp {
  const trimmed = pattern.trim();
  if (trimmed === '') throw new Error('path pattern is empty');
  return globToRegex(/[*?]/.test(trimmed) ? trimmed : `*${trimmed}*`);
}

/** Comma-separated `--patterns`; empty entries are dropped. */
export function compilePathPatterns(patterns: string): RegExp[] {
  const compiled = patterns
    .split(',')
    .map((pattern) => pattern.trim())
    .filter((pattern) => pattern !== '')
    .map(compilePathPattern);
  if (compiled.length === 0) throw new Error('--patterns needs at least one glob');
  return compiled;
}

function nameOf(candidate: string): string {
  return candidate.split('/').pop() ?? candidate;
}

/**
 * A pattern matches a candidate by its own name, or by its full path when it
 * names one (`Memory/facts/*`). Bare patterns never span segments.
 */
function matchesCandidate(candidate: string, patterns: readonly RegExp[]): boolean {
  return patterns.some((pattern) => pattern.test(nameOf(candidate)) || pattern.test(candidate));
}

/**
 * Candidate directories (and, with `--files`, files) implied by indexed paths.
 *
 * Nothing here touches the filesystem: an empty folder leaves no indexed path, so
 * it cannot be a candidate. Sorting is shallowest-first, then by name, so a parent
 * is always listed before the children the reader is about to descend into.
 */
export function findPathMatches(
  indexedPaths: Iterable<string>,
  patterns: readonly RegExp[],
  options: { files?: boolean } = {},
): string[] {
  const candidates = new Set<string>();
  for (const notePath of indexedPaths) {
    const segments = notePath.split('/');
    segments.pop();
    let directory = '';
    for (const segment of segments) {
      directory = directory === '' ? segment : `${directory}/${segment}`;
      if (matchesCandidate(directory, patterns)) candidates.add(directory);
    }
    if (options.files === true && matchesCandidate(notePath, patterns)) candidates.add(notePath);
  }

  return [...candidates].sort((left, right) => {
    const leftDepth = left.split('/').length;
    const rightDepth = right.split('/').length;
    if (leftDepth !== rightDepth) return leftDepth - rightDepth;
    const byName = nameOf(left).localeCompare(nameOf(right));
    return byName !== 0 ? byName : left.localeCompare(right);
  });
}

/** True when `notePath` is one of `prefixes` or sits below one. */
export function isUnderPrefix(notePath: string, prefixes: readonly string[]): boolean {
  return prefixes.some((prefix) => {
    let normalized = prefix.replaceAll('\\', '/').trim();
    while (normalized.startsWith('./')) normalized = normalized.slice(2);
    while (normalized.startsWith('/')) normalized = normalized.slice(1);
    while (normalized.endsWith('/')) normalized = normalized.slice(0, -1);
    if (normalized === '') return true;
    return notePath === normalized || notePath.startsWith(`${normalized}/`);
  });
}
