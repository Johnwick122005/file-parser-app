import { parseCsv } from './csvParser.js';
import { parseExcel } from './excelParser.js';
import { parseJson } from './jsonParser.js';
import { parsePdf } from './pdfParser.js';
import { parseDocx } from './docxParser.js';
import { parseText } from './textParser.js';
import { detectKind, type DetectedKind } from './detect.js';
import { ocrEnabled, ocrImage, ocrPdf, pdfNeedsOcr, ocrProvider } from './ocr.js';

export type ParsedResult =
  | { kind: 'records'; rows: Record<string, unknown>[]; meta?: Record<string, unknown> }
  | { kind: 'document'; text: string; meta?: Record<string, unknown> };

export { detectKind, type DetectedKind };

export async function parseByKind(
  kind: DetectedKind,
  buffer: Buffer,
  filename: string,
): Promise<ParsedResult> {
  switch (kind) {
    case 'csv':
    case 'tsv': {
      const { rows, skipped } = await parseCsv(buffer, {
        delimiter: kind === 'tsv' ? '\t' : ',',
      });
      return { kind: 'records', rows, meta: { skipped } };
    }
    case 'excel':
      return parseExcel(buffer);
    case 'json':
      return parseJson(buffer);
    case 'pdf': {
      const parsed = await parsePdf(buffer);
      if (parsed.kind !== 'document') return parsed;
      const pageCount = Number(parsed.meta?.pageCount ?? 0);
      if (!pdfNeedsOcr(parsed.text, pageCount)) return parsed;
      const ocr = await ocrPdf(buffer);
      return {
        kind: 'document',
        text: ocr.text,
        meta: {
          pageCount: ocr.pageCount,
          ocr: true,
          ocrBackend: ocrProvider().name,
          nativeTextChars: parsed.text.trim().length,
        },
      };
    }
    case 'docx':
      return parseDocx(buffer);
    case 'image': {
      if (!ocrEnabled()) throw new Error('Image uploads require OCR_ENABLED=true');
      const ext = filename.toLowerCase().split('.').pop() ?? 'png';
      return {
        kind: 'document',
        text: await ocrImage(buffer, ext),
        meta: { ocr: true, ocrBackend: ocrProvider().name },
      };
    }
    default:
      return parseText(buffer);
  }
}

export async function parseFile(
  mime: string,
  filename: string,
  buffer: Buffer,
): Promise<ParsedResult> {
  return parseByKind(detectKind(mime, filename, buffer), buffer, filename);
}
