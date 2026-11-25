import type { ExtractResult } from './types.js';

function normalizeText(text: string): string {
  return text.replace(/\r\n?/g, '\n').split('\u0000').join('').trim();
}

export function extractTxt(buffer: Buffer): ExtractResult {
  return { text: normalizeText(buffer.toString('utf8').replace(/^\uFEFF/, '')), meta: {} };
}

interface NotebookCell {
  cell_type?: string;
  source?: string | string[];
}

export function extractIpynb(buffer: Buffer): ExtractResult {
  const parsed = JSON.parse(buffer.toString('utf8')) as { cells?: NotebookCell[] };
  const sections: string[] = [];
  for (const [index, cell] of (parsed.cells ?? []).entries()) {
    const source = Array.isArray(cell.source) ? cell.source.join('') : (cell.source ?? '');
    if (!source.trim()) continue;
    const kind = cell.cell_type === 'code' ? 'code' : 'markdown';
    sections.push(`## Cell ${index + 1} (${kind})\n\n${source.trimEnd()}`);
  }
  return {
    text: normalizeText(sections.join('\n\n')),
    meta: { cells: parsed.cells?.length ?? 0 },
  };
}

interface ZipEntry {
  async(type: 'string'): Promise<string>;
  async(type: 'nodebuffer'): Promise<Buffer>;
}

interface ZipArchive {
  files: Record<string, { dir: boolean } & ZipEntry>;
  file(name: string): ZipEntry | null;
}

interface JsZipConstructor {
  new (): { loadAsync(data: Buffer): Promise<ZipArchive> };
}

async function loadZip(buffer: Buffer): Promise<ZipArchive> {
  const module = (await import('jszip')) as unknown as { default?: JsZipConstructor };
  const JSZip = module.default ?? (module as unknown as JsZipConstructor);
  return new JSZip().loadAsync(buffer);
}

interface XmindTopic {
  title?: string;
  children?: { attached?: XmindTopic[]; detached?: XmindTopic[] };
  rootTopic?: XmindTopic;
}

function collectXmindJsonTopic(topic: XmindTopic | undefined, out: string[], depth: number): void {
  if (!topic) return;
  const title = topic.title?.trim();
  if (title) out.push(`${'#'.repeat(Math.min(depth + 1, 6))} ${title}`);
  for (const child of topic.children?.attached ?? []) collectXmindJsonTopic(child, out, depth + 1);
  for (const child of topic.children?.detached ?? []) collectXmindJsonTopic(child, out, depth + 1);
}

function decodeXmlEntities(text: string): string {
  return text
    .replaceAll('&lt;', '<')
    .replaceAll('&gt;', '>')
    .replaceAll('&quot;', '"')
    .replaceAll('&apos;', "'")
    .replaceAll('&amp;', '&');
}

export async function extractXmind(buffer: Buffer): Promise<ExtractResult> {
  const zip = await loadZip(buffer);
  const contentJson = zip.file('content.json');
  if (contentJson) {
    const parsed = JSON.parse(await contentJson.async('string')) as Array<{
      rootTopic?: XmindTopic;
    }>;
    const out: string[] = [];
    for (const sheet of parsed) collectXmindJsonTopic(sheet.rootTopic, out, 0);
    return { text: out.join('\n\n'), meta: { format: 'content.json' } };
  }

  const contentXml = zip.file('content.xml');
  if (contentXml) {
    const xml = await contentXml.async('string');
    const titles = [...xml.matchAll(/<title[^>]*>([\s\S]*?)<\/title>/g)].map((match) =>
      decodeXmlEntities(match[1] ?? '').trim(),
    );
    return {
      text: titles.filter(Boolean).join('\n\n'),
      meta: { format: 'content.xml' },
    };
  }

  throw new Error('XMind archive has neither content.json nor content.xml');
}
