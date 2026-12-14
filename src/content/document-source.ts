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
// Legacy cache directory name (vault root). When a `<bmdDir>` is configured
// (e.g. `<vault>/.bmd`), the cache lives in `<bmdDir>/cache` instead. Both keep
// the extraction cache inside bmd's own index boundary.
const CACHE_DIRECTORY = '.bmd.db-cache';
const HASH_CHUNK_BYTES = 1024 * 1024;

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

/**
 * Hash a file without loading it: fixed-size chunks are folded into the digest as they
 * are read. A 500MB video therefore costs one chunk of memory here, not the whole file.
 */
async function contentHashFile(filePath: string): Promise<string> {
  const hash = createHash('blake2b512');
  for await (const chunk of fs.createReadStream(filePath, {
    highWaterMark: HASH_CHUNK_BYTES,
  }) as AsyncIterable<Buffer>) {
    hash.update(chunk);
  }
  return hash.digest('hex').slice(0, 16);
}

/**
 * Synchronous twin of `contentHashFile`, for the read path (`readNotes` is synchronous
 * by contract, so `createReadStream` is not usable there). Same digest, same memory
 * bound: chunks are read into one reused buffer.
 */
function contentHashFileSync(filePath: string): string {
  const hash = createHash('blake2b512');
  const buffer = Buffer.allocUnsafe(HASH_CHUNK_BYTES);
  const fd = fs.openSync(filePath, 'r');
  try {
    let read: number;
    while ((read = fs.readSync(fd, buffer, 0, buffer.length, null)) > 0) {
      hash.update(buffer.subarray(0, read));
    }
  } finally {
    fs.closeSync(fd);
  }
  return hash.digest('hex').slice(0, 16);
}

function documentCacheDir(): string {
  const bmdDir = config.bmdDir;
  return bmdDir ? path.join(bmdDir, 'cache') : path.join(config.vaultPath, CACHE_DIRECTORY);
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

async function extract(
  kind: SourceKind,
  fullPath: string,
  buffer: Buffer | undefined,
): Promise<ExtractResult> {
  // These two extractors read from the path (ffmpeg / Word compound files) and must
  // never receive a buffer, which is what keeps large media out of memory.
  if (kind === 'doc') return extractDoc(fullPath);
  if (kind === 'audio' || kind === 'video') return extractMedia(fullPath);

  const data = buffer ?? (await fs.promises.readFile(fullPath));
  switch (kind) {
    case 'pdf':
      return extractPdf(data);
    case 'docx':
      return extractDocx(data);
    case 'pptx':
      return extractPptx(data);
    case 'xlsx':
      return extractXlsx(data);
    case 'html':
      return extractHtml(data);
    case 'txt':
      return extractTxt(data);
    case 'ipynb':
      return extractIpynb(data);
    case 'xmind':
      return extractXmind(data);
  }
}

/**
 * Extract one non-Markdown document. The content hash is both the dedupe key
 * (identical copies are extracted once) and the cache filename, so a touched
 * mtime with unchanged bytes reuses the previous extraction.
 *
 * `buffer` is optional: callers that already hold the bytes (small files) pass them
 * so nothing is read twice; callers that do not (large files) get a streamed hash.
 */
export async function extractDocument(
  fullPath: string,
  buffer?: Buffer,
  knownHash?: string,
): Promise<ExtractedDocument> {
  const kind = sourceKindForPath(fullPath);
  if (kind === null) throw new Error(`Unsupported document source: ${fullPath}`);
  const hash = knownHash ?? (buffer ? contentHash(buffer) : await contentHashFile(fullPath));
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
    return readCache(contentHashFileSync(fullPath))?.text ?? null;
  } catch {
    return null;
  }
}
