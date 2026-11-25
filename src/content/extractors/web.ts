import type { ExtractResult } from './types.js';

function normalizeText(text: string): string {
  return text
    .replace(/\r\n?/g, '\n')
    .split('\n')
    .map((line) => line.trimEnd())
    .join('\n')
    .replace(/[ \t][ \t]+/g, ' ')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

export async function extractHtml(buffer: Buffer): Promise<ExtractResult> {
  const { load } = await import('cheerio');
  const $ = load(buffer.toString('utf8'));
  $('script, style, noscript, template').remove();
  const title = $('title').first().text().trim();
  const body = $('body').length > 0 ? $('body').text() : $.text();
  const text = normalizeText([title ? `# ${title}` : '', body].filter(Boolean).join('\n\n'));
  return { text, meta: { title, extractor: 'cheerio' } };
}
