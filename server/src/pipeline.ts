/** Shared parse -> normalize -> validate -> embed pipeline used by preview and the worker. */
import { detectKind, parseByKind } from './parser/index.js';
import { normalizeRows } from './normalize/index.js';
import { fuzzyDedupe } from './normalize/fuzzy.js';
import { validateRows, type RowIssue } from './validate/rows.js';
import type { FieldRule } from './normalize/rules.js';
import { embed } from './ai/embeddings.js';
import { extractStructured } from './ai/extract.js';
import { ocrDocument, ocrProvider, pdfPagesNeedOcr } from './parser/ocr.js';

const MARKDOWN_OCR = (process.env.OCR_MARKDOWN ?? process.env.PDF_MARKDOWN ?? 'false')
  .toLowerCase() === 'true';

export interface PipelineOptions {
  embedRecords?: boolean;
  embedDocument?: boolean;
  fuzzy?: boolean;
  checkDb?: boolean;
  extract?: boolean;
  /** Ask a markdown-capable OCR backend for structured Markdown on PDFs. */
  ocrMarkdown?: boolean;
}

export interface QuarantinedRow {
  row: Record<string, unknown>;
  issues: RowIssue[];
}

export interface PipelineOutput {
  detected: string;
  kind: 'records' | 'document';
  rows?: Record<string, unknown>[];
  quarantined?: QuarantinedRow[];
  embeddings?: number[][];
  dropped?: number;
  rules?: Record<string, FieldRule>;
  text?: string;
  documentEmbedding?: number[];
  meta?: Record<string, unknown>;
  extracted?: boolean;
}

export async function processBuffer(
  buffer: Buffer,
  filename: string,
  mime: string,
  options: PipelineOptions = {},
): Promise<PipelineOutput> {
  const detected = detectKind(mime, filename, buffer);
  const parsed = await parseByKind(detected, buffer, filename);

  let effective = parsed;

  // pdf.js reports native text per page, so OCR can be decided on the sparse
  // pages instead of a whole-document average. Fall back to pdfNeedsOcr when
  // a parser did not supply pageChars.
  if (parsed.kind === 'document' && detected === 'pdf' && parsed.meta?.ocr !== true) {
    const pageCount = Number(parsed.meta?.pageCount ?? 0);
    if (pdfPagesNeedOcr(parsed.meta?.pageChars, parsed.text, pageCount)) {
      try {
        const wantMarkdown = options.ocrMarkdown ?? MARKDOWN_OCR;
        const ocr = await ocrDocument(buffer, { markdown: wantMarkdown });
        effective = {
          kind: 'document',
          text: ocr.text,
          meta: {
            ...parsed.meta,
            pageCount: ocr.pageCount || pageCount,
            ocr: true,
            ocrBackend: ocrProvider().name,
            nativeTextChars: parsed.text.trim().length,
            ...(ocr.meta ?? {}),
          },
        };
      } catch (err) {
        console.warn('[pipeline] PDF OCR failed, keeping native text:', err);
      }
    }
  }

  // The diagram routes OCR output through the LLM; plain text goes straight to document_text.
  if (effective.kind === 'document' && effective.meta?.ocr === true && options.extract !== false) {
    try {
      const record = await extractStructured(effective.text);
      if (record) {
        effective = {
          kind: 'records',
          rows: [record],
          meta: { ...parsed.meta, llmExtracted: true },
        };
      }
    } catch (err) {
      // LLM extraction is best-effort; fall back to storing raw document text.
      console.warn('[pipeline] LLM extraction failed:', err);
    }
  }

  if (effective.kind === 'records') {
    const normalized = normalizeRows(effective.rows);
    const { valid, quarantined } = validateRows(normalized.rows, normalized.rules);
    let rows = valid;
    let embeddings: number[][] = [];

    if (options.embedRecords !== false) {
      try {
        embeddings = await embed(rows.map((row) => JSON.stringify(row)));
      } catch (err) {
        console.warn('[pipeline] record embedding failed:', err);
        embeddings = [];
      }
    }

    if (options.fuzzy !== false && embeddings.length === rows.length && rows.length > 1) {
      const flags = await fuzzyDedupe(embeddings, { checkDb: options.checkDb === true });
      rows = rows.filter((_, i) => flags[i]);
      embeddings = embeddings.filter((_, i) => flags[i]);
    }

    return {
      detected,
      kind: 'records',
      rows,
      quarantined,
      embeddings,
      dropped: normalized.dropped,
      rules: normalized.rules,
      meta: effective.meta,
      extracted: Boolean(effective.meta?.llmExtracted),
    };
  }

  let documentEmbedding: number[] | undefined;
  if (options.embedDocument !== false) {
    try {
      documentEmbedding = (await embed([effective.text]))[0];
    } catch (err) {
      console.warn('[pipeline] document embedding failed:', err);
      documentEmbedding = undefined;
    }
  }

  return {
    detected,
    kind: 'document',
    text: effective.text,
    documentEmbedding,
    meta: effective.meta,
  };
}
