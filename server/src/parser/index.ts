import { parseCsv } from './csvParser.js';
import { parseExcel } from './excelParser.js';
import { parseJson } from './jsonParser.js';
import { parsePdf } from './pdfParser.js';
import { parseDocx } from './docxParser.js';
import { parseText } from './textParser.js';
import {
  detectImageExtension,
  detectKind,
  extractExtension,
  type DetectedKind,
} from './detect.js';
import {
  defaultWantMarkdown,
  isRichCloudPrimary,
  ocrDocument,
  ocrEnabled,
  ocrProvider,
} from './ocr.js';

export type ParsedResult =
  | { kind: 'records'; rows: Record<string, unknown>[]; meta?: Record<string, unknown> }
  | { kind: 'document'; text: string; meta?: Record<string, unknown> };

export { detectKind, type DetectedKind };

function mimeForImageExt(ext: string): string {
  switch (ext) {
    case 'jpg':
    case 'jpeg':
      return 'image/jpeg';
    case 'webp':
      return 'image/webp';
    case 'gif':
      return 'image/gif';
    case 'bmp':
      return 'image/bmp';
    case 'tif':
    case 'tiff':
      return 'image/tiff';
    default:
      return 'image/png';
  }
}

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
    case 'pdf':
      // Native PDF pass here; pipeline.ts upgrades to LlamaParse / ocria-nano full parsing.
      return parsePdf(buffer);
    case 'docx': {
      // When LlamaParse is primary, parse DOCX with full tables, diagrams, and layout; fall back to mammoth.
      if (isRichCloudPrimary()) {
        try {
          const rich = await ocrDocument(buffer, {
            markdown: defaultWantMarkdown(),
            filename: filename.endsWith('.docx') ? filename : `${filename}.docx`,
            mime: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
          });
          return {
            kind: 'document',
            text: rich.text,
            meta: {
              pageCount: rich.pageCount,
              richParsed: true,
              ocr: false,
              ocrBackend: rich.meta?.ocrBackend ?? ocrProvider().name,
              ...(rich.meta ?? {}),
            },
          };
        } catch (err) {
          console.warn('[parser] Cloud DOCX parse failed, falling back to local mammoth:', err);
        }
      }
      return parseDocx(buffer);
    }
    case 'pptx': {
      const rich = await ocrDocument(buffer, {
        markdown: defaultWantMarkdown(),
        filename: filename.endsWith('.pptx') ? filename : `${filename}.pptx`,
        mime: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
      });
      return {
        kind: 'document',
        text: rich.text,
        meta: {
          pageCount: rich.pageCount,
          richParsed: true,
          ocr: false,
          ocrBackend: rich.meta?.ocrBackend ?? ocrProvider().name,
          ...(rich.meta ?? {}),
        },
      };
    }
    case 'image': {
      if (!ocrEnabled()) throw new Error('Image uploads require OCR_ENABLED=true');
      const ext = detectImageExtension(buffer) ?? (extractExtension(filename) || 'png');
      const rich = await ocrDocument(buffer, {
        markdown: defaultWantMarkdown(),
        filename: filename.includes('.') ? filename : `image.${ext}`,
        mime: mimeForImageExt(ext),
      });
      return {
        kind: 'document',
        text: rich.text,
        meta: {
          pageCount: rich.pageCount || 1,
          ocr: true,
          ocrBackend: rich.meta?.ocrBackend ?? ocrProvider().name,
          ...(rich.meta ?? {}),
        },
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
