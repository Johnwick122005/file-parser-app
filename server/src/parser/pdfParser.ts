import { getDocument } from 'pdfjs-dist/legacy/build/pdf.mjs';
import type { ParsedResult } from './index.js';

/** Native-text PDF pass. Per-page character counts let callers decide which pages need OCR. */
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
        const pageText = content.items
          .map((item) => ('str' in item && typeof item.str === 'string' ? item.str : ''))
          .join(' ');
        chunks.push(pageText);
        pageChars.push(pageText.trim().length);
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
        ...(info ? { info } : {}),
      },
    };
  } finally {
    await loadingTask.destroy().catch(() => {});
  }
}
