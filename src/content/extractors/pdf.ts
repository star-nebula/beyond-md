import type { ExtractResult } from './types.js';

const MAX_HEADING = 4;

interface OutlineItem {
  title?: string;
  dest?: unknown;
  items?: Array<OutlineItem | OutlineItem[]>;
}

interface PdfPageText {
  str?: string;
  hasEOL?: boolean;
}

interface PdfTextContent {
  items: PdfPageText[];
}

interface PdfDocument {
  numPages: number;
  getPage(pageNumber: number): Promise<{ getTextContent(): Promise<PdfTextContent> }>;
  getOutline(): Promise<OutlineItem[] | null>;
  getDestination(id: string): Promise<unknown[] | null>;
  getPageIndex(ref: unknown): Promise<number>;
  destroy?(): Promise<void>;
}

interface PdfLoadingTask {
  promise: Promise<PdfDocument>;
  destroy?(): Promise<void>;
}

interface PdfModule {
  getDocument(options: {
    data: Uint8Array;
    useSystemFonts?: boolean;
    isEvalSupported?: boolean;
    disableFontFace?: boolean;
  }): PdfLoadingTask;
}

function headingLevel(level: number): number {
  return Math.min(level + 2, MAX_HEADING);
}

function resolveDestination(dest: unknown): unknown {
  return Array.isArray(dest) ? dest[0] : dest;
}

async function outlineByPage(doc: PdfDocument): Promise<Map<number, Array<[number, string]>>> {
  const byPage = new Map<number, Array<[number, string]>>();
  const seen = new Set<string>();
  const outline = await doc.getOutline().catch(() => null);
  if (!outline) return byPage;

  const resolvePage = async (item: OutlineItem): Promise<number | null> => {
    if (item.dest === undefined || item.dest === null) return null;
    try {
      const destination =
        typeof item.dest === 'string' ? await doc.getDestination(item.dest) : item.dest;
      const ref = resolveDestination(destination);
      if (ref === undefined || ref === null) return null;
      return await doc.getPageIndex(ref);
    } catch {
      return null;
    }
  };

  const walk = async (items: Array<OutlineItem | OutlineItem[]>, level: number): Promise<void> => {
    for (const item of items) {
      if (Array.isArray(item)) {
        await walk(item, level + 1);
        continue;
      }
      const title = String(item.title ?? '').trim();
      const page = await resolvePage(item);
      if (!title || page === null || page < 0) continue;
      const key = `${page}\0${title}`;
      if (!seen.has(key)) {
        seen.add(key);
        const entries = byPage.get(page) ?? [];
        entries.push([level, title]);
        byPage.set(page, entries);
      }
      if (item.items?.length) await walk(item.items, level + 1);
    }
  };

  await walk(outline, 0);
  return byPage;
}

export async function extractPdf(buffer: Buffer): Promise<ExtractResult> {
  const pdfjs = (await import('pdfjs-dist/legacy/build/pdf.mjs')) as unknown as PdfModule;
  const task = pdfjs.getDocument({
    data: new Uint8Array(buffer),
    useSystemFonts: true,
    isEvalSupported: false,
    disableFontFace: true,
  });
  const doc = await task.promise;
  try {
    const pages: string[] = [];
    for (let pageNumber = 1; pageNumber <= doc.numPages; pageNumber++) {
      try {
        const page = await doc.getPage(pageNumber);
        const content = await page.getTextContent();
        let text = '';
        for (const item of content.items) {
          text += item.str ?? '';
          if (item.hasEOL) text += '\n';
        }
        pages.push(
          text
            .split('\n')
            .map((line) => line.trimEnd())
            .join('\n')
            .replace(/[ \t][ \t]+/g, ' ')
            .trim(),
        );
      } catch {
        pages.push('');
      }
    }

    const byPage = await outlineByPage(doc);
    const chunks: string[] = [];
    let textPages = 0;
    let tocEntries = 0;
    for (const [index, text] of pages.entries()) {
      const headings = (byPage.get(index) ?? []).map(
        ([level, title]) => `${'#'.repeat(headingLevel(level))} ${title}`,
      );
      tocEntries += headings.length;
      if (!text && headings.length === 0) continue;
      if (text) textPages++;
      chunks.push([...headings, ...(text ? [text] : [])].join('\n\n'));
    }

    return {
      text: chunks.join('\n\n').trim(),
      meta: { pages: pages.length, text_pages: textPages, toc_entries: tocEntries },
    };
  } finally {
    await task.destroy?.().catch(() => undefined);
    await doc.destroy?.().catch(() => undefined);
  }
}
