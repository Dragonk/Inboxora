import { findMatches } from './find.ts';
import { pdfTextIndex } from './pdfText.ts';

export interface PdfSearchMatch { page: number; snippet: string; start: number; end: number }
/** The slice of PDFDocumentProxy the search needs, so the loop is testable without pdf.js. */
export interface PdfTextContent { items: readonly unknown[] }
export interface PdfSearchSource {
  numPages: number;
  getPage(number: number): Promise<{ getTextContent(): Promise<PdfTextContent> }>;
}

export const PDF_SEARCH_CHARACTER_LIMIT = 20 * 1024 * 1024;
export const PDF_SEARCH_MATCH_LIMIT = 10000;
/** Yield at least every this many pages, and earlier after this much text. */
export const PDF_SEARCH_PAGE_BATCH = 5;
export const PDF_SEARCH_YIELD_CHARACTERS = 64 * 1024;

export interface PdfSearchOptions {
  isActive?: () => boolean;
  onProgress?: (matches: PdfSearchMatch[]) => void;
  yieldToMain?: () => Promise<void>;
  characterLimit?: number;
  matchLimit?: number;
}

/**
 * Searches pages in order while handing control back to the main thread in
 * bounded batches. Text extraction is already asynchronous; the literal match
 * scan and snippet building are the synchronous cost this bounds.
 */
export async function searchPdfPages(source: PdfSearchSource, query: string, options: PdfSearchOptions = {}): Promise<PdfSearchMatch[]> {
  const { isActive = () => true, onProgress, yieldToMain = () => new Promise<void>(resolve => setTimeout(resolve, 0)),
    characterLimit = PDF_SEARCH_CHARACTER_LIMIT, matchLimit = PDF_SEARCH_MATCH_LIMIT } = options;
  const found: PdfSearchMatch[] = []; let characters = 0; let sinceYield = 0; let pagesSinceYield = 0;
  for (let number = 1; number <= source.numPages; number++) {
    if (!isActive()) return found;
    const page = await source.getPage(number); if (!isActive()) return found;
    const content = await page.getTextContent(); if (!isActive()) return found;
    const items = content.items.flatMap(item => {
      if (!item || typeof item !== 'object' || !('str' in item)) return [];
      const text = item as { str: unknown; hasEOL?: unknown };
      return typeof text.str === 'string' ? [{ str: text.str, hasEOL: text.hasEOL === true }] : [];
    });
    const { text } = pdfTextIndex(items);
    characters += text.length;
    if (characters > characterLimit) throw new Error('LIMIT');
    for (const hit of findMatches(text, query)) {
      found.push({ page: number, start: hit.start, end: hit.end, snippet: text.slice(Math.max(0, hit.start - 35), Math.min(text.length, hit.end + 55)) });
      if (found.length >= matchLimit) break;
    }
    sinceYield += text.length; pagesSinceYield++;
    if (pagesSinceYield >= PDF_SEARCH_PAGE_BATCH || sinceYield >= PDF_SEARCH_YIELD_CHARACTERS) {
      onProgress?.([...found]);
      await yieldToMain(); sinceYield = 0; pagesSinceYield = 0;
      if (!isActive()) return found;
    }
    if (found.length >= matchLimit) break;
  }
  return found;
}
