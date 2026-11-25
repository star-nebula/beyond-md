import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { config } from '../runtime/config.js';
import { extractMedia } from './extractors/media.js';
import { extractIpynb, extractTxt, extractXmind } from './extractors/misc.js';
import { extractDoc, extractDocx, extractPptx, extractXlsx } from './extractors/office.js';
import { extractPdf } from './extractors/pdf.js';
import type { ExtractResult } from './extractors/types.js';
import { extractHtml } from './extractors/web.js';
import { sourceExtension, sourceKindForPath, type SourceKind } from './source-formats.js';

const CACHE_VERSION = 1;
// Named under the `.bmd.db*` prefix so the only files bmd writes inside a vault
// stay inside the documented runtime boundary.
const CACHE_DIRECTORY = '.bmd.db-cache';

export interface ExtractedDocument {
  text: string;
  meta: Record<string, unknown>;
  hash: string;
  source: { source: SourceKind; ext: string; extractor: string };
}

interface CachedDocument extends ExtractResult {
  version: number;
  ext: string;
}

/** blake2b-128 content key: stable across copies, short enough for a filename. */
export function contentHash(buffer: Buffer): string {
  return createHash('blake2b512').update(buffer).digest('hex').slice(0, 16);
}

export function documentCacheDir(): string {
  return path.join(config.vaultPath, CACHE_DIRECTORY);
}

function cachePath(hash: string): string {
  return path.join(documentCacheDir(), `${hash}.json`);
}

function readCache(hash: string): CachedDocument | null {
  try {
    const raw = fs.readFileSync(cachePath(hash), 'utf8');
    const parsed = JSON.parse(raw) as CachedDocument;
    if (parsed.version !== CACHE_VERSION || typeof parsed.text !== 'string') return null;
    return parsed;
  } catch {
    return null;
  }
}

function writeCache(hash: string, value: CachedDocument): void {
  try {
    fs.mkdirSync(documentCacheDir(), { recursive: true });
    fs.writeFileSync(cachePath(hash), JSON.stringify(value), 'utf8');
  } catch {
    // A read-only vault must not fail indexing; extraction simply repeats next run.
  }
}

function extractorName(kind: SourceKind): string {
  switch (kind) {
    case 'pdf':
      return 'pdfjs-dist';
    case 'docx':
      return 'mammoth';
    case 'doc':
      return 'word-extractor';
    case 'pptx':
      return 'jszip';
    case 'xlsx':
      return 'exceljs';
    case 'html':
      return 'cheerio';
    case 'audio':
    case 'video':
      return 'transformers';
    case 'ipynb':
      return 'ipynb-json';
    case 'xmind':
      return 'jszip';
    case 'txt':
      return 'text';
  }
}

async function extract(kind: SourceKind, fullPath: string, buffer: Buffer): Promise<ExtractResult> {
  switch (kind) {
    case 'pdf':
      return extractPdf(buffer);
    case 'docx':
      return extractDocx(buffer);
    case 'doc':
      return extractDoc(fullPath);
    case 'pptx':
      return extractPptx(buffer);
    case 'xlsx':
      return extractXlsx(buffer);
    case 'html':
      return extractHtml(buffer);
    case 'audio':
    case 'video':
      return extractMedia(fullPath);
    case 'txt':
      return extractTxt(buffer);
    case 'ipynb':
      return extractIpynb(buffer);
    case 'xmind':
      return extractXmind(buffer);
  }
}

/**
 * Extract one non-Markdown document. The content hash is both the dedupe key
 * (identical copies are extracted once) and the cache filename, so a touched
 * mtime with unchanged bytes reuses the previous extraction.
 */
export async function extractDocument(
  fullPath: string,
  buffer: Buffer,
  knownHash?: string,
): Promise<ExtractedDocument> {
  const kind = sourceKindForPath(fullPath);
  if (kind === null) throw new Error(`Unsupported document source: ${fullPath}`);
  const hash = knownHash ?? contentHash(buffer);
  const cached = readCache(hash);
  const result = cached ?? (await extract(kind, fullPath, buffer));
  if (!cached) {
    writeCache(hash, {
      version: CACHE_VERSION,
      ext: sourceExtension(fullPath),
      text: result.text,
      meta: result.meta,
    });
  }
  return {
    text: result.text,
    meta: result.meta,
    hash,
    source: { source: kind, ext: sourceExtension(fullPath), extractor: extractorName(kind) },
  };
}

/**
 * Synchronous cache lookup for `read`. Returns null when the file was never
 * extracted (or the cache was deleted); callers then fall back to the indexed
 * body instead of dumping binary bytes.
 */
export function readCachedDocumentText(fullPath: string): string | null {
  try {
    const buffer = fs.readFileSync(fullPath);
    const cached = readCache(contentHash(buffer));
    return cached?.text ?? null;
  } catch {
    return null;
  }
}
