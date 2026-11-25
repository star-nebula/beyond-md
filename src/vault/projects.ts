import { readFileSync, readdirSync, statSync } from 'node:fs';
import path from 'node:path';
import { parse as parseYaml } from 'yaml';

interface SplitNote {
  meta: Record<string, unknown>;
  body: string;
}

function splitFrontmatter(text: string): SplitNote {
  const normalized = text.replace(/\r\n/g, '\n');
  if (!normalized.startsWith('---\n')) return { meta: {}, body: text };
  const end = normalized.indexOf('\n---\n', 4);
  if (end < 0) return { meta: {}, body: text };
  const raw = normalized.slice(4, end);
  const body = normalized.slice(end + 5);
  try {
    const parsed: unknown = parseYaml(raw);
    return {
      meta: parsed && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : {},
      body,
    };
  } catch {
    return { meta: {}, body };
  }
}

function asText(value: unknown): string {
  if (value === null || value === undefined) return '';
  if (Array.isArray(value)) return value.map(asText).filter(Boolean).join(' ');
  if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean')
    return String(value).trim();
  return '';
}

function readText(file: string): string {
  return readFileSync(file, 'utf8');
}

function comparePaths(a: string, b: string): number {
  const lowerA = a.toLowerCase();
  const lowerB = b.toLowerCase();
  if (lowerA !== lowerB) return lowerA < lowerB ? -1 : 1;
  return a < b ? -1 : a > b ? 1 : 0;
}

function markdownFiles(directory: string): string[] {
  try {
    return readdirSync(directory)
      .filter((name) => name.toLowerCase().endsWith('.md'))
      .map((name) => path.join(directory, name))
      .filter((file) => statSync(file).isFile())
      .sort(comparePaths);
  } catch {
    return [];
  }
}

function directories(directory: string): string[] {
  try {
    return readdirSync(directory)
      .filter((name) => !name.startsWith('.') && !name.startsWith('_'))
      .map((name) => path.join(directory, name))
      .filter((entry) => statSync(entry).isDirectory())
      .sort(comparePaths);
  } catch {
    return [];
  }
}

function latestHandoff(base: string): string | null {
  const files = markdownFiles(path.join(base, 'Handoffs'));
  return files.length > 0 ? files[files.length - 1]! : null;
}

function firstHeadingParagraph(body: string, limit = 400): string {
  const lines = body.split('\n').map((line) => line.trim());
  const out: string[] = [];
  for (const line of lines) {
    if (!line || line.startsWith('#')) {
      if (out.length > 0) break;
      continue;
    }
    out.push(line);
  }
  return out.join(' ').slice(0, limit);
}

function relative(vaultPath: string, file: string): string {
  return path.relative(vaultPath, file).split(path.sep).join('/');
}

export function projectIndex(vaultPath: string): Record<string, unknown> {
  const projectsDir = path.join(vaultPath, 'Memory', 'facts', 'projects');
  const items = directories(projectsDir).flatMap((entry) => {
    const projectMd = path.join(entry, 'Project.md');
    try {
      if (!statSync(projectMd).isFile()) return [];
    } catch {
      return [];
    }
    const { meta } = splitFrontmatter(readText(projectMd));
    const decisions = markdownFiles(path.join(entry, 'Decisions')).length;
    const handoff = latestHandoff(entry);
    return [
      {
        project_id: asText(meta.project_id) || path.basename(entry),
        title: asText(meta.title) || path.basename(entry),
        status: asText(meta.status),
        state_authority: asText(meta.state_authority),
        task_project_key: asText(meta.task_project_key),
        last_updated: asText(meta.last_updated),
        review_on: asText(meta.review_on),
        path: relative(vaultPath, projectMd),
        decisions,
        handoffs: markdownFiles(path.join(entry, 'Handoffs')).length,
        latest_handoff: handoff ? relative(vaultPath, handoff) : '',
      },
    ];
  });
  return { vault: vaultPath.split(path.sep).join('/'), projects: items, count: items.length };
}

function resolveProjectKey(projectsDir: string, key: string): string {
  if (asText(key) === '') throw new Error('project_id is required');
  try {
    if (statSync(path.join(projectsDir, key)).isDirectory()) return key;
  } catch {
    // Fall through to the task_project_key alias lookup.
  }
  for (const entry of directories(projectsDir)) {
    const projectMd = path.join(entry, 'Project.md');
    try {
      const { meta } = splitFrontmatter(readText(projectMd));
      if (asText(meta.task_project_key).toLowerCase() === key.toLowerCase())
        return path.basename(entry);
    } catch {
      // A broken Project.md cannot alias another project.
    }
  }
  const vaultPath = path.dirname(path.dirname(path.dirname(projectsDir)));
  const known = projectIndex(vaultPath) as {
    projects?: Array<{ project_id: string }>;
  };
  throw new Error(
    `unknown project_id: ${key}; known: ${(known.projects ?? []).map((item) => item.project_id).join(', ')}`,
  );
}

export function projectContext(
  vaultPath: string,
  projectId: string,
  decisionLimit = 10,
): Record<string, unknown> {
  const projectsDir = path.join(vaultPath, 'Memory', 'facts', 'projects');
  const key = resolveProjectKey(projectsDir, (projectId ?? '').trim());
  const base = path.join(projectsDir, key);
  const projectMd = path.join(base, 'Project.md');
  try {
    if (!statSync(projectMd).isFile()) throw new Error('missing');
  } catch {
    throw new Error(`project has no Project.md: ${key}`);
  }
  const { meta, body } = splitFrontmatter(readText(projectMd));

  const decisions = markdownFiles(path.join(base, 'Decisions'))
    .slice(-decisionLimit)
    .map((file) => {
      const parsed = splitFrontmatter(readText(file));
      return {
        path: relative(vaultPath, file),
        title: asText(parsed.meta.title) || path.basename(file, '.md'),
        status: asText(parsed.meta.status),
        created: asText(parsed.meta.created),
        summary: firstHeadingParagraph(parsed.body),
      };
    });

  const rules = markdownFiles(path.join(base, 'Notes')).flatMap((file) => {
    const parsed = splitFrontmatter(readText(file));
    if (asText(parsed.meta.type) !== 'project-rule') return [];
    return [
      {
        path: relative(vaultPath, file),
        title: asText(parsed.meta.title) || path.basename(file, '.md'),
        status: asText(parsed.meta.status),
      },
    ];
  });

  let handoff: Record<string, unknown> = {};
  const latest = latestHandoff(base);
  if (latest) {
    const parsed = splitFrontmatter(readText(latest));
    handoff = {
      path: relative(vaultPath, latest),
      title: asText(parsed.meta.title) || path.basename(latest, '.md'),
      status: asText(parsed.meta.status),
      last_updated: asText(parsed.meta.last_updated),
      summary: firstHeadingParagraph(parsed.body),
    };
  }

  return {
    project_id: asText(meta.project_id) || key,
    status: asText(meta.status),
    state_authority: asText(meta.state_authority),
    task_project_key: asText(meta.task_project_key),
    path: relative(vaultPath, projectMd),
    last_updated: asText(meta.last_updated),
    review_on: asText(meta.review_on),
    review_status: asText(meta.review_status),
    source: meta.source ?? [],
    body: body.trim(),
    decisions,
    Rules: rules,
    handoff,
    boundary:
      'Project state authority is the external repo for code projects; Project.md is an entry and summary, not a second source of truth.',
  };
}
