import { getDocument } from 'pdfjs-dist/legacy/build/pdf.mjs';
import type { ParsedResult } from './index.js';

/** Full native-text PDF pass with per-page text and character counts (no page or char truncation). */
export async function parsePdf(buffer: Buffer): Promise<ParsedResult> {
  // pdf.js transfers typed arrays to its worker, so hand it a copy of the bytes.
  const loadingTask = getDocument({ data: new Uint8Array(buffer) });

  try {
    const doc = await loadingTask.promise;
    const chunks: string[] = [];
    const pageChars: number[] = [];

    // PDF.js page numbers are 1-based.
    for (let i = 1; i <= doc.numPages; i++) {
      const page = await doc.getPage(i);
      try {
        const content = await page.getTextContent();
        let pageText = '';
        for (const item of content.items) {
          if ('str' in item && typeof item.str === 'string') {
            pageText += item.str;
            pageText += 'hasEOL' in item && item.hasEOL ? '\n' : ' ';
          }
        }
        const cleaned = pageText.trim();
        chunks.push(cleaned);
        pageChars.push(cleaned.length);
      } finally {
        page.cleanup();
      }
    }

    let info: Record<string, unknown> | undefined;
    try {
      const metadata = await doc.getMetadata();
      if (metadata.info && typeof metadata.info === 'object') {
        info = metadata.info as Record<string, unknown>;
      }
    } catch {
      // /Info metadata is optional; never fail a parse because of it.
    }

    return {
      kind: 'document',
      text: chunks.join('\n\n'),
      meta: {
        pageCount: doc.numPages,
        pageChars,
        pages: chunks.map((pageText, idx) => ({
          page: idx + 1,
          chars: pageChars[idx] ?? pageText.length,
          text: pageText,
        })),
        ...(info ? { info } : {}),
      },
    };
  } finally {
    await loadingTask.destroy().catch(() => {});
  }
}
