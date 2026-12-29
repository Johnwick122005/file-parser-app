/** Shared parse -> normalize -> validate -> embed pipeline used by preview and the worker. */
import { detectKind, parseByKind } from './parser/index.js';
import type { CsvSkippedRow } from './parser/csvParser.js';
import { normalizeRows } from './normalize/index.js';
import { normalizeHeaders } from './normalize/records.js';
import { fuzzyDedupe } from './normalize/fuzzy.js';
import { validateRows, type RowIssue } from './validate/rows.js';
import type { FieldRule } from './normalize/rules.js';
import {
  embed,
  embedDocumentChunks,
  splitDocumentIntoChunks,
  type EmbeddedChunk,
} from './ai/embeddings.js';
import { extractStructured } from './ai/extract.js';
import {
  defaultWantMarkdown,
  ocrDocument,
  ocrProvider,
  pdfNeedsAdvancedOcr,
} from './parser/ocr.js';

const SNAPSHOT_MAX_ROWS = 500;
const SNAPSHOT_MAX_CHARS = 250_000;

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
  trackStage: (
    fileId: number,
    stageKey: string,
    status: 'pending' | 'running' | 'done' | 'failed' | 'skipped',
    details?: string,
  ) => void;
}

export interface QuarantinedRow {
  row: Record<string, unknown>;
  issues: RowIssue[];
  rowNumber?: number;
}

export interface HeaderMapping {
  raw: string;
  normalized: string;
  type: string;
}

export interface ParsedJsonSnapshot {
  detected: string;
  parser: {
    kind: 'records' | 'document';
    totalRows?: number;
    headers?: string[];
    rows?: Record<string, unknown>[];
    totalChars?: number;
    text?: string;
    pages?: unknown[];
    ocrText?: string;
    llmExtracted?: Record<string, unknown> | null;
    meta?: Record<string, unknown>;
  };
  normalized: {
    kind: 'records' | 'document';
    headerMappings?: HeaderMapping[];
    rules?: Record<string, FieldRule>;
    dropped?: number;
    fuzzyRemoved?: number;
    validCount?: number;
    quarantinedCount?: number;
    rows?: Record<string, unknown>[];
    quarantined?: QuarantinedRow[];
    totalChars?: number;
    chunkCount?: number;
    text?: string;
  };
}

export interface PipelineOutput {
  detected: string;
  kind: 'records' | 'document';
  rows?: Record<string, unknown>[];
  rowNumbers?: number[];
  quarantined?: QuarantinedRow[];
  embeddings?: number[][];
  dropped?: number;
  rules?: Record<string, FieldRule>;
  /** Full document text (also populated when LLM extracts records from an OCR document so nothing is ever lost). */
  text?: string;
  documentEmbedding?: number[];
  documentChunks?: Array<{
    chunkIndex: number;
    pageNumber: number | null;
    content: string;
    embedding?: number[];
  }>;
  meta?: Record<string, unknown>;
  extracted?: boolean;
  parsedJson: ParsedJsonSnapshot;
}

function buildHeaderMappings(
  rawRows: Record<string, unknown>[],
  rules: Record<string, FieldRule>,
): HeaderMapping[] {
  const first = rawRows[0];
  if (!first) return [];
  const rawKeys = Object.keys(first);
  const normKeys = Object.keys(normalizeHeaders(first, true));
  return rawKeys.map((rawKey, idx) => {
    const normalized = normKeys[idx] ?? rawKey;
    return {
      raw: rawKey,
      normalized,
      type: rules[normalized]?.type ?? 'text',
    };
  });
}

function cleanMetaForSnapshot(meta?: Record<string, unknown>): Record<string, unknown> | undefined {
  if (!meta) return undefined;
  const { pages: _pages, ...rest } = meta;
  return rest;
}

export async function processBuffer(
  buffer: Buffer,
  filename: string,
  mime: string,
  options: PipelineOptions = {},
  track?: TrackContext,
): Promise<PipelineOutput> {
  const trackStage = track?.trackStage ?? (() => {});

  function stage(
    key: string,
    status: 'pending' | 'running' | 'done' | 'failed' | 'skipped',
    details?: string,
  ) {
    if (track) trackStage(track.fileId, key, status, details);
  }

  stage('detect', 'running');
  const detected = detectKind(mime, filename, buffer);
  stage('detect', 'done', `detected: ${detected}`);

  stage('parse', 'running');
  const parsed = await parseByKind(detected, buffer, filename);
  stage(
    'parse',
    'done',
    `kind: ${parsed.kind}, ${
      parsed.kind === 'records'
        ? `rows: ${parsed.rows.length}`
        : `chars: ${parsed.text.length}`
    }`,
  );

  let effective = parsed;
  let ocrTextCaptured: string | undefined =
    (detected === 'image' || parsed.meta?.richParsed === true) && parsed.kind === 'document'
      ? parsed.text
      : undefined;
  let llmExtractedRecord: Record<string, unknown> | null = null;
  let isScannedShortPdf = false;

  // Unified rich parsing / OCR stage:
  // - Images & cloud-parsed DOCX/PPTX already ran rich parsing during parseByKind.
  // - PDFs run LlamaParse (when cloud primary) or LiteParse ocria-nano on sparse/complex layouts.
  if (detected === 'image') {
    const backendName = String(parsed.meta?.ocrBackend ?? ocrProvider().name);
    const fbNote = parsed.meta?.ocrFallbackUsed
      ? ` (fallback from ${String(parsed.meta.ocrFallbackFrom)})`
      : '';
    stage('ocr', 'done', `OCR complete via ${backendName}${fbNote}: ${parsed.kind === 'document' ? parsed.text.length : 0} chars`);
  } else if ((detected === 'docx' || detected === 'pptx') && parsed.meta?.richParsed === true) {
    const backendName = String(parsed.meta?.ocrBackend ?? ocrProvider().name);
    const pages = Number(parsed.meta?.pageCount ?? 1);
    stage('ocr', 'done', `Rich parse via ${backendName}: ${pages} page(s), ${parsed.kind === 'document' ? parsed.text.length : 0} chars`);
  } else if (parsed.kind === 'document' && detected === 'pdf' && parsed.meta?.ocr !== true) {
    stage('ocr', 'running', 'Analyzing PDF for full-fidelity parsing / OCR');
    const pageCount = Number(parsed.meta?.pageCount ?? 0);
    const nativeChars = parsed.text.trim().length;
    isScannedShortPdf = pageCount <= 5 && nativeChars < 80 * Math.max(1, pageCount);

    const check = await pdfNeedsAdvancedOcr(buffer, parsed.meta?.pageChars, parsed.text, pageCount);
    if (check.needed) {
      try {
        const wantMarkdown = options.ocrMarkdown ?? defaultWantMarkdown();
        const ocr = await ocrDocument(buffer, {
          markdown: wantMarkdown,
          filename: filename.endsWith('.pdf') ? filename : `${filename}.pdf`,
          mime: 'application/pdf',
        });
        const backendName = String(ocr.meta?.ocrBackend ?? ocrProvider().name);
        const fbNote = ocr.meta?.ocrFallbackUsed
          ? ` (fallback from ${String(ocr.meta.ocrFallbackFrom)})`
          : '';
        ocrTextCaptured = ocr.text;
        effective = {
          kind: 'document',
          text: ocr.text,
          meta: {
            ...parsed.meta,
            pageCount: ocr.pageCount || pageCount,
            ocr: isScannedShortPdf,
            richParsed: true,
            ocrBackend: backendName,
            ocrReason: check.reason,
            nativeTextChars: nativeChars,
            ...(ocr.meta ?? {}),
          },
        };
        stage('ocr', 'done', `Parsed via ${backendName}${fbNote}: ${ocr.pageCount} page(s), ${ocr.text.length} chars`);
      } catch (err) {
        console.warn('[pipeline] PDF rich parse/OCR failed, keeping native text:', err);
        stage('ocr', 'failed', String(err));
      }
    } else {
      stage('ocr', 'skipped', check.reason);
    }
  } else {
    stage('ocr', 'skipped', 'Not a PDF/DOCX/PPTX/image requiring rich parse or OCR');
  }

  // Always preserve full document text & pages even if LLM extraction extracts a structured record.
  const fullDocumentText = effective.kind === 'document' ? effective.text : undefined;
  const pagesMeta = Array.isArray(effective.meta?.pages)
    ? (effective.meta?.pages as Array<{ page?: number; text?: string }>)
    : Array.isArray(parsed.meta?.pages)
      ? (parsed.meta?.pages as Array<{ page?: number; text?: string }>)
      : undefined;

  // Run schema-guided LLM extraction only on images or short scanned PDFs (invoices/receipts/forms),
  // NEVER discarding the full document text when extraction succeeds!
  const shouldExtract =
    effective.kind === 'document' &&
    options.extract !== false &&
    (detected === 'image' || isScannedShortPdf);

  if (shouldExtract && effective.kind === 'document') {
    stage('extract', 'running', 'LLM structured extraction');
    try {
      const record = await extractStructured(effective.text);
      if (record) {
        llmExtractedRecord = record;
        effective = {
          kind: 'records',
          rows: [record],
          meta: { ...effective.meta, llmExtracted: true },
        };
        stage('extract', 'done', `Extracted fields: ${Object.keys(record).join(', ')}`);
      } else {
        stage('extract', 'skipped', 'No structured invoice/contact fields found');
      }
    } catch (err) {
      console.warn('[pipeline] LLM extraction failed:', err);
      stage('extract', 'failed', String(err));
    }
  } else {
    stage('extract', 'skipped', 'Full document preserved (not a scanned form/image)');
  }

  const rawParserSnapshot: ParsedJsonSnapshot['parser'] =
    parsed.kind === 'records'
      ? {
          kind: 'records',
          totalRows: parsed.rows.length,
          headers: Array.from(new Set(parsed.rows.slice(0, SNAPSHOT_MAX_ROWS).flatMap((r) => Object.keys(r)))),
          rows: parsed.rows.slice(0, SNAPSHOT_MAX_ROWS),
          meta: cleanMetaForSnapshot(parsed.meta),
        }
      : {
          kind: 'document',
          totalChars: (ocrTextCaptured ?? parsed.text).length,
          text: (ocrTextCaptured ?? parsed.text).slice(0, SNAPSHOT_MAX_CHARS),
          ...(pagesMeta ? { pages: pagesMeta } : {}),
          ...(ocrTextCaptured ? { ocrText: ocrTextCaptured.slice(0, SNAPSHOT_MAX_CHARS) } : {}),
          ...(llmExtractedRecord ? { llmExtracted: llmExtractedRecord } : {}),
          meta: cleanMetaForSnapshot(effective.meta),
        };

  if (effective.kind === 'records') {
    stage('normalize', 'running', `Normalizing ${effective.rows.length} rows`);
    const normalized = normalizeRows(effective.rows);
    stage(
      'normalize',
      'done',
      `Normalized: ${normalized.rows.length} rows, dropped ${normalized.dropped}`,
    );

    stage('validate', 'running');
    const { valid, validRowNumbers, quarantined } = validateRows(
      normalized.rows,
      normalized.rules,
      normalized.rowNumbers,
    );

    const skippedCsv = Array.isArray(effective.meta?.skipped)
      ? (effective.meta.skipped as CsvSkippedRow[])
      : [];
    for (const s of skippedCsv) {
      quarantined.push({
        row: { _csv_line: s.line },
        issues: [{ field: '_csv', message: s.reason }],
        rowNumber: s.line > 0 ? s.line : 0,
      });
    }

    let rows = valid;
    let rowNumbers = validRowNumbers;
    stage('validate', 'done', `Valid: ${valid.length}, quarantined: ${quarantined.length}`);

    let embeddings: number[][] = [];
    let documentEmbedding: number[] | undefined;
    let documentChunks: PipelineOutput['documentChunks'];

    if (options.embedRecords !== false && rows.length > 0) {
      stage('embed', 'running', `Embedding ${rows.length} records`);
      try {
        embeddings = await embed(rows.map((row) => JSON.stringify(row)));
        if (fullDocumentText && options.embedDocument !== false) {
          const docEmb = await embedDocumentChunks(fullDocumentText, pagesMeta);
          documentEmbedding = docEmb.documentEmbedding;
          documentChunks = docEmb.chunks;
        }
        stage('embed', 'done', `Embedded ${embeddings.length} records${documentChunks ? ` + ${documentChunks.length} doc chunk(s)` : ''}`);
      } catch (err) {
        console.warn('[pipeline] record embedding failed:', err);
        stage('embed', 'failed', String(err));
        embeddings = [];
      }
    } else {
      stage('embed', 'skipped', rows.length === 0 ? 'No valid rows to embed' : 'Embedding disabled');
    }

    const shouldFuzzy =
      options.fuzzy !== false &&
      embeddings.length === rows.length &&
      (rows.length > 1 || (rows.length === 1 && options.checkDb === true));

    let fuzzyRemoved = 0;
    if (shouldFuzzy) {
      stage('fuzzy', 'running', `Fuzzy dedupe on ${rows.length} records`);
      const flags = await fuzzyDedupe(embeddings, { checkDb: options.checkDb === true });
      const before = rows.length;
      rows = rows.filter((_, i) => flags[i]);
      rowNumbers = rowNumbers.filter((_, i) => flags[i]);
      embeddings = embeddings.filter((_, i) => flags[i]);
      fuzzyRemoved = before - rows.length;
      stage('fuzzy', 'done', `Removed ${fuzzyRemoved} near-duplicates`);
    } else {
      stage('fuzzy', 'skipped', 'Fuzzy dedupe disabled or not applicable');
    }

    if (fullDocumentText && !documentChunks) {
      documentChunks = splitDocumentIntoChunks(fullDocumentText, pagesMeta);
    }

    const parsedJson: ParsedJsonSnapshot = {
      detected,
      parser: rawParserSnapshot,
      normalized: {
        kind: 'records',
        headerMappings: buildHeaderMappings(effective.rows, normalized.rules),
        rules: normalized.rules,
        dropped: normalized.dropped,
        fuzzyRemoved,
        validCount: rows.length,
        quarantinedCount: quarantined.length,
        rows: rows.slice(0, SNAPSHOT_MAX_ROWS),
        quarantined: quarantined.slice(0, SNAPSHOT_MAX_ROWS),
        ...(fullDocumentText
          ? { totalChars: fullDocumentText.length, text: fullDocumentText.slice(0, SNAPSHOT_MAX_CHARS) }
          : {}),
      },
    };

    return {
      detected,
      kind: 'records',
      rows,
      rowNumbers,
      quarantined,
      embeddings,
      dropped: normalized.dropped,
      rules: normalized.rules,
      text: fullDocumentText,
      documentEmbedding,
      documentChunks,
      meta: effective.meta,
      extracted: Boolean(effective.meta?.llmExtracted),
      parsedJson,
    };
  }

  stage('normalize', 'skipped', 'Document payload');
  stage('validate', 'skipped', 'Document payload');
  stage('fuzzy', 'skipped', 'Document payload');

  let documentEmbedding: number[] | undefined;
  let documentChunks: PipelineOutput['documentChunks'] = splitDocumentIntoChunks(effective.text, pagesMeta);

  if (options.embedDocument !== false) {
    stage('embed', 'running', `Chunking & embedding ${documentChunks.length} document chunk(s)`);
    try {
      const embedded: { documentEmbedding?: number[]; chunks: EmbeddedChunk[] } =
        await embedDocumentChunks(effective.text, pagesMeta);
      documentEmbedding = embedded.documentEmbedding;
      documentChunks = embedded.chunks;
      stage('embed', 'done', `Embedded ${documentChunks.length} chunk(s) across full document`);
    } catch (err) {
      console.warn('[pipeline] document embedding failed:', err);
      stage('embed', 'failed', String(err));
      documentEmbedding = undefined;
    }
  } else {
    stage('embed', 'skipped', 'Document embedding disabled');
  }

  const parsedJson: ParsedJsonSnapshot = {
    detected,
    parser: rawParserSnapshot,
    normalized: {
      kind: 'document',
      totalChars: effective.text.length,
      chunkCount: documentChunks.length,
      text: effective.text.slice(0, SNAPSHOT_MAX_CHARS),
    },
  };

  return {
    detected,
    kind: 'document',
    text: effective.text,
    documentEmbedding,
    documentChunks,
    meta: effective.meta,
    parsedJson,
  };
}
