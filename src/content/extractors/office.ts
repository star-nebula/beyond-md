import type { ExtractResult } from './types.js';

function decodeXmlEntities(text: string): string {
  return text
    .replaceAll('&lt;', '<')
    .replaceAll('&gt;', '>')
    .replaceAll('&quot;', '"')
    .replaceAll('&apos;', "'")
    .replaceAll('&amp;', '&');
}

function normalizeText(text: string): string {
  return text
    .replace(/\r\n?/g, '\n')
    .split('\n')
    .map((line) => line.trimEnd())
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

export async function extractDocx(buffer: Buffer): Promise<ExtractResult> {
  const mammoth = await import('mammoth');
  const result = await mammoth.extractRawText({ buffer });
  return { text: normalizeText(result.value), meta: { extractor: 'mammoth' } };
}

interface WordDocument {
  getBody(): string;
  getHeaders?(options?: { includeFooters?: boolean }): string;
  getFootnotes?(): string;
}

interface WordExtractorConstructor {
  new (): { extract(source: string | Buffer): Promise<WordDocument> };
}

export async function extractDoc(filePath: string): Promise<ExtractResult> {
  const module = (await import('word-extractor')) as unknown as {
    default?: WordExtractorConstructor;
  };
  const WordExtractor = module.default ?? (module as unknown as WordExtractorConstructor);
  const extractor = new WordExtractor();
  const document = await extractor.extract(filePath);
  const parts = [document.getBody()];
  try {
    parts.push(document.getHeaders?.() ?? '');
    parts.push(document.getFootnotes?.() ?? '');
  } catch {
    // Header/footnote extraction is best-effort; the body is what matters.
  }
  return {
    text: normalizeText(parts.filter(Boolean).join('\n\n')),
    meta: { extractor: 'word-extractor' },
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

function slideOrder(name: string): number {
  return Number(/slide(\d+)\.xml$/i.exec(name)?.[1] ?? 0);
}

export async function extractPptx(buffer: Buffer): Promise<ExtractResult> {
  const zip = await loadZip(buffer);
  const slides = Object.keys(zip.files)
    .filter((name) => /^ppt\/slides\/slide\d+\.xml$/i.test(name))
    .sort((a, b) => slideOrder(a) - slideOrder(b));
  const sections: string[] = [];
  for (const [index, name] of slides.entries()) {
    const entry = zip.file(name);
    if (!entry) continue;
    const xml = await entry.async('string');
    const texts: string[] = [];
    for (const match of xml.matchAll(/<a:t(?:\s[^>]*)?>([\s\S]*?)<\/a:t>/g)) {
      const text = decodeXmlEntities(match[1] ?? '').trim();
      if (text) texts.push(text);
    }
    sections.push(`## Slide ${index + 1}\n\n${texts.join('\n')}`.trim());
  }
  return {
    text: normalizeText(sections.join('\n\n')),
    meta: { slides: slides.length, extractor: 'jszip' },
  };
}

interface ExcelCell {
  value?: unknown;
}

interface ExcelRow {
  eachCell(options: { includeEmpty: boolean }, callback: (cell: ExcelCell) => void): void;
  cellCount: number;
}

interface ExcelWorksheet {
  name: string;
  eachRow(options: { includeEmpty: boolean }, callback: (row: ExcelRow) => void): void;
}

interface ExcelWorkbook {
  xlsx: { load(buffer: Buffer): Promise<unknown> };
  worksheets: ExcelWorksheet[];
}

interface ExcelModule {
  default?: { Workbook: new () => ExcelWorkbook };
  Workbook?: new () => ExcelWorkbook;
}

function cellText(value: unknown): string {
  if (value === null || value === undefined) return '';
  if (typeof value === 'string') return value;
  if (typeof value === 'number' || typeof value === 'boolean' || typeof value === 'bigint')
    return String(value);
  if (value instanceof Date) return value.toISOString();
  if (typeof value === 'object') {
    const record = value as {
      richText?: Array<{ text?: string }>;
      text?: string;
      result?: unknown;
      formula?: string;
      hyperlink?: string;
      error?: string;
    };
    if (Array.isArray(record.richText))
      return record.richText.map((part) => part.text ?? '').join('');
    if (record.text !== undefined) return String(record.text);
    if (record.result !== undefined) return cellText(record.result);
    if (record.formula !== undefined) return '';
    if (record.hyperlink !== undefined) return record.hyperlink;
    if (record.error !== undefined) return record.error;
  }
  return '';
}

export async function extractXlsx(buffer: Buffer): Promise<ExtractResult> {
  const module = (await import('exceljs')) as unknown as ExcelModule;
  const Workbook = module.default?.Workbook ?? module.Workbook;
  if (!Workbook) throw new Error('exceljs Workbook constructor is unavailable');
  const workbook = new Workbook();
  await workbook.xlsx.load(buffer);
  const sections: string[] = [];
  let rows = 0;
  for (const sheet of workbook.worksheets) {
    const lines: string[] = [];
    sheet.eachRow({ includeEmpty: false }, (row) => {
      const values: string[] = [];
      row.eachCell({ includeEmpty: true }, (cell) => values.push(cellText(cell.value)));
      while (values.length > 0 && values[values.length - 1] === '') values.pop();
      if (values.some((value) => value !== '')) {
        lines.push(values.join('\t'));
        rows++;
      }
    });
    if (lines.length > 0) sections.push(`## ${sheet.name}\n\n${lines.join('\n')}`);
  }
  return {
    text: normalizeText(sections.join('\n\n')),
    meta: { sheets: workbook.worksheets.length, rows, extractor: 'exceljs' },
  };
}
