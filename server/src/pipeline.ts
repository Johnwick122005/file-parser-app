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

export interface TrackContext {
  fileId: number;
  filename: string;
  trackStage: (fileId: number, stageKey: string, status: 'pending' | 'running' | 'done' | 'failed' | 'skipped', details?: string) => void;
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
  track?: TrackContext
): Promise<PipelineOutput> {
  const trackStage = track?.trackStage ?? (() => {});

  function stage(key: string, status: 'pending' | 'running' | 'done' | 'failed' | 'skipped', details?: string) {
    if (track) trackStage(track.fileId, key, status, details);
  }

  stage('detect', 'running');
  const detected = detectKind(mime, filename, buffer);
  stage('detect', 'done', `detected: ${detected}`);

  stage('parse', 'running');
  const parsed = await parseByKind(detected, buffer, filename);
  stage('parse', 'done', `kind: ${parsed.kind}, rows: ${parsed.kind === 'records' ? parsed.rows.length : 'N/A'}`);

  let effective = parsed;

  // pdf.js reports native text per page, so OCR can be decided on the sparse
  // pages instead of a whole-document average. Fall back to pdfNeedsOcr when
  // a parser did not supply pageChars.
  if (parsed.kind === 'document' && detected === 'pdf' && parsed.meta?.ocr !== true) {
    stage('ocr', 'running', 'Checking if PDF needs OCR');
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
        stage('ocr', 'done', `OCR complete: ${ocr.pageCount} pages, ${ocr.text.length} chars`);
      } catch (err) {
        console.warn('[pipeline] PDF OCR failed, keeping native text:', err);
        stage('ocr', 'failed', String(err));
      }
    } else {
      stage('ocr', 'skipped', 'Native text sufficient');
    }
  }

  // The diagram routes OCR output through the LLM; plain text goes straight to document_text.
  if (effective.kind === 'document' && effective.meta?.ocr === true && options.extract !== false) {
    stage('extract', 'running', 'LLM structured extraction');
    try {
      const record = await extractStructured(effective.text);
      if (record) {
        effective = {
          kind: 'records',
          rows: [record],
          meta: { ...parsed.meta, llmExtracted: true },
        };
        stage('extract', 'done', `Extracted fields: ${Object.keys(record).join(', ')}`);
      } else {
        stage('extract', 'skipped', 'No structured data found');
      }
    } catch (err) {
      // LLM extraction is best-effort; fall back to storing raw document text.
      console.warn('[pipeline] LLM extraction failed:', err);
      stage('extract', 'failed', String(err));
    }
  } else if (effective.kind === 'document') {
    stage('extract', 'skipped', 'Not an OCR document or extraction disabled');
  }

  if (effective.kind === 'records') {
    stage('normalize', 'running', `Normalizing ${effective.rows.length} rows`);
    const normalized = normalizeRows(effective.rows);
    stage('normalize', 'done', `Normalized: ${normalized.rows.length} rows, dropped ${normalized.dropped}`);

    stage('validate', 'running');
    const { valid, quarantined } = validateRows(normalized.rows, normalized.rules);
    let rows = valid;
    stage('validate', 'done', `Valid: ${valid.length}, quarantined: ${quarantined.length}`);

    let embeddings: number[][] = [];

    if (options.embedRecords !== false) {
      stage('embed', 'running', `Embedding ${rows.length} records`);
      try {
        embeddings = await embed(rows.map((row) => JSON.stringify(row)));
        stage('embed', 'done', `Embedded ${embeddings.length} records`);
      } catch (err) {
        console.warn('[pipeline] record embedding failed:', err);
        stage('embed', 'failed', String(err));
        embeddings = [];
      }
    } else {
      stage('embed', 'skipped', 'Embedding disabled');
    }

    if (options.fuzzy !== false && embeddings.length === rows.length && rows.length > 1) {
      stage('fuzzy', 'running', `Fuzzy dedupe on ${rows.length} records`);
      const flags = await fuzzyDedupe(embeddings, { checkDb: options.checkDb === true });
      const before = rows.length;
      rows = rows.filter((_, i) => flags[i]);
      embeddings = embeddings.filter((_, i) => flags[i]);
      stage('fuzzy', 'done', `Removed ${before - rows.length} near-duplicates`);
    } else {
      stage('fuzzy', 'skipped', 'Fuzzy dedupe disabled or not applicable');
    }

    stage('persist', 'running', `Persisting ${rows.length} rows to database`);
    // Actual persistence happens in worker after this returns
    stage('persist', 'done');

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
    stage('embed', 'running', 'Embedding document text');
    try {
      documentEmbedding = (await embed([effective.text]))[0];
      stage('embed', 'done', 'Document embedded');
    } catch (err) {
      console.warn('[pipeline] document embedding failed:', err);
      stage('embed', 'failed', String(err));
      documentEmbedding = undefined;
    }
  } else {
    stage('embed', 'skipped', 'Document embedding disabled');
  }

  stage('persist', 'running', 'Persisting document to database');
  stage('persist', 'done');

  return {
    detected,
    kind: 'document',
    text: effective.text,
    documentEmbedding,
    meta: effective.meta,
  };
}