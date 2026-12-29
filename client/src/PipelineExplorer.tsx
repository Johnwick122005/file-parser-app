import React, { useState, useEffect, useMemo, useRef } from 'react';

// ---------- inline icons ----------

interface IconProps {
  size?: number;
  className?: string;
}

function I({ children, size = 18, className = '' }: { children: React.ReactNode; size?: number; className?: string }) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      strokeLinejoin="round"
      className={className}
    >
      {children}
    </svg>
  );
}

const UploadIcon = (p: IconProps) => <I {...p}><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4" /><polyline points="17 8 12 3 7 8" /><line x1="12" y1="3" x2="12" y2="15" /></I>;
const SearchIcon = (p: IconProps) => <I {...p}><circle cx="11" cy="11" r="8" /><line x1="21" y1="21" x2="16.65" y2="16.65" /></I>;
const ParserIcon = (p: IconProps) => <I {...p}><polyline points="16 18 22 12 16 6" /><polyline points="8 6 2 12 8 18" /></I>;
const SparkIcon = (p: IconProps) => <I {...p}><path d="M12 3l1.9 5.8a2 2 0 0 0 1.3 1.3L21 12l-5.8 1.9a2 2 0 0 0-1.3 1.3L12 21l-1.9-5.8a2 2 0 0 0-1.3-1.3L3 12l5.8-1.9a2 2 0 0 0 1.3-1.3z" /></I>;
const BroomIcon = (p: IconProps) => <I {...p}><path d="M19.36 2.72 20.6 3.96a1 1 0 0 1 0 1.42l-4.95 4.95-2.12-2.12 4.95-4.95a1 1 0 0 1 1.42 0Z" /><path d="M13.53 8.21 5.07 16.67a2 2 0 0 0-.53 1l-.54 2.7a1 1 0 0 0 1.18 1.18l2.7-.54a2 2 0 0 0 1-.53l8.46-8.46" /></I>;
const ShieldIcon = (p: IconProps) => <I {...p}><path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z" /></I>;
const DbIcon = (p: IconProps) => <I {...p}><ellipse cx="12" cy="5" rx="9" ry="3" /><path d="M3 5v14a9 3 0 0 0 18 0V5" /><path d="M3 12a9 3 0 0 0 18 0" /></I>;
const CheckIcon = (p: IconProps) => <I {...p}><polyline points="20 6 9 17 4 12" /></I>;
const XIcon = (p: IconProps) => <I {...p}><line x1="18" y1="6" x2="6" y2="18" /><line x1="6" y1="6" x2="18" y2="18" /></I>;
const PlayIcon = (p: IconProps) => <I {...p}><polygon points="6 3 20 12 6 21" /></I>;
const ResetIcon = (p: IconProps) => <I {...p}><path d="M3 12a9 9 0 1 0 9-9 9.75 9.75 0 0 0-6.74 2.74L3 8" /><path d="M3 3v5h5" /></I>;

// ---------- shared types ----------

export interface PipelineUploadSummary {
  id: string;
  filename: string;
  mime_type: string;
  size_bytes?: string;
  status: string;
  error: string | null;
  created_at: string;
  record_count: string;
  quarantined_count?: string;
}

interface LiveStage {
  key: string;
  label: string;
  icon: string;
  status: 'pending' | 'running' | 'done' | 'failed' | 'skipped';
  duration?: number;
  details?: string;
}

interface ParsedBlock {
  kind: string;
  level?: number;
  text?: string;
  lines?: string[];
  header?: string[];
  rows?: string[][];
}

interface ParsedPageJson {
  page: number;
  chars?: number;
  text?: string;
  blocks?: ParsedBlock[];
}

interface HeaderMapping {
  raw: string;
  normalized: string;
  type: string;
}

interface ParsedJsonSnapshot {
  detected: string;
  parser: {
    kind: 'records' | 'document';
    totalRows?: number;
    headers?: string[];
    rows?: Record<string, unknown>[];
    totalChars?: number;
    text?: string;
    pages?: ParsedPageJson[];
    ocrText?: string;
    llmExtracted?: Record<string, unknown> | null;
    meta?: Record<string, unknown>;
  };
  normalized: {
    kind: 'records' | 'document';
    headerMappings?: HeaderMapping[];
    rules?: Record<string, { type: string }>;
    dropped?: number;
    fuzzyRemoved?: number;
    validCount?: number;
    quarantinedCount?: number;
    rows?: Record<string, unknown>[];
    quarantined?: Array<{
      rowNumber?: number;
      row: Record<string, unknown>;
      issues: Array<{ field: string; message: string }>;
    }>;
    totalChars?: number;
    text?: string;
  };
}

interface LiveFilePipeline {
  file: {
    id: number;
    filename: string;
    mimeType: string;
    sizeBytes: number;
    status: string;
    error: string | null;
    createdAt: string;
  };
  stages: LiveStage[];
  parsedJson?: ParsedJsonSnapshot | null;
  records: Array<{ rowNumber: number; data: Record<string, unknown> }>;
  quarantined: Array<{
    rowNumber: number;
    data: Record<string, unknown>;
    reasons: Array<{ field: string; message: string }>;
  }>;
  document: { content: string; pageCount: number | null; totalChars: number; chunkCount?: number } | null;
  totalFileRecords?: number;
  totalFileQuarantined?: number;
  totalDbRecords: number;
}

const STAGE_DESCRIPTIONS: Record<string, string> = {
  upload: 'Multipart upload stored in shared volume, logged in uploaded_files, and queued on BullMQ/Redis.',
  detect: 'Magic bytes checked first, followed by MIME type and extension to select the matching parser.',
  parse: 'Deterministic parser extracts raw rows (CSV/TSV/Excel/ODS/JSON) or document text (PDF/DOCX/TXT/Image).',
  ocr: 'Per-page native text check via pdfjs-dist; sparse PDFs and images run through Tesseract or LiteParse OCR.',
  extract: 'Local Ollama LLM extracts structured JSON from OCR text and validates with Zod (falls back to document_text).',
  normalize: 'Snake-cases headers, coerces inferred types (number/date/email/boolean/phone), drops empty rows, and deduplicates.',
  validate: 'Compiled Zod schemas validate every row; invalid rows are quarantined with field-level reasons.',
  embed: 'Generates 768-dim vectors via Ollama (nomic-embed-text) for semantic search, RAG, and fuzzy dedupe.',
  fuzzy: 'Cosine similarity dedupe in-batch and against PostgreSQL record_embeddings HNSW index.',
  persist: 'Atomically writes normalized_records, quarantined_records, record_embeddings, or document_text in one transaction.',
};

function stageIconForKey(key: string): (p: IconProps) => React.ReactElement {
  switch (key) {
    case 'upload': return UploadIcon;
    case 'detect': return SearchIcon;
    case 'parse': return ParserIcon;
    case 'ocr':
    case 'extract': return SparkIcon;
    case 'normalize': return BroomIcon;
    case 'validate': return ShieldIcon;
    case 'persist': return DbIcon;
    default: return SparkIcon;
  }
}

function fmtCell(value: unknown): string {
  if (value === null || value === undefined) return '';
  if (typeof value === 'object') return JSON.stringify(value);
  return String(value);
}

function badgeClassForStatus(status: string): string {
  if (status === 'normalized' || status === 'done') return 'success';
  if (status === 'failed') return 'danger';
  if (status === 'queued' || status === 'skipped') return 'warning';
  if (status === 'processing' || status === 'parsed' || status === 'running') return 'info';
  return 'default';
}

// ---------- demo sample files (fallback / sandbox mode) ----------

interface SampleFile {
  id: string;
  name: string;
  kind: string;
  note: string;
  rawText: string;
  rawRows: Record<string, unknown>[] | null;
  ocrText?: string;
  ocrRow?: Record<string, unknown>;
  needsOcr: boolean;
}

const SAMPLES: SampleFile[] = [
  {
    id: 'csv',
    name: 'vendor-invoices.csv',
    kind: 'csv',
    note: 'Messy spreadsheet: spaced headers, comma numbers, dupes, empty row',
    rawText:
`Invoice No | Vendor Name  |  Amount (INR) |      Date | Email
INV-1041 | Meridian Traders | 48,200 | 18-11-2026 | BILLING@Meridian.in
INV-1041 | Meridian Traders | 48200 | 18/11/2026 | billing@meridian.in
INV-1043 | Northstar Supplies | 9,320.50 | 22-11-2026 | sales@northstar.com
         |            |        |            |
INV-1045 | Deccan IT Services | 134,000 | 30-11-2026 | ap@deccanit.in`,
    rawRows: [
      { 'Invoice No': 'INV-1041', 'Vendor Name ': 'Meridian Traders', ' Amount (INR)': '48,200', Date: '18-11-2026', Email: 'BILLING@Meridian.in' },
      { 'Invoice No': 'INV-1041', 'Vendor Name ': 'Meridian Traders', ' Amount (INR)': '48200', Date: '18/11/2026', Email: 'billing@meridian.in' },
      { 'Invoice No': 'INV-1043', 'Vendor Name ': 'Northstar Supplies', ' Amount (INR)': '9,320.50', Date: '22-11-2026', Email: 'sales@northstar.com' },
      { 'Invoice No': '', 'Vendor Name ': '', ' Amount (INR)': '', Date: '', Email: '' },
      { 'Invoice No': 'INV-1045', 'Vendor Name ': 'Deccan IT Services', ' Amount (INR)': '134,000', Date: '30-11-2026', Email: 'ap@deccanit.in' },
    ],
    needsOcr: false,
  },
  {
    id: 'scan',
    name: 'scanned-invoice.pdf',
    kind: 'pdf',
    note: 'Scanned invoice PDF: no native text layer, so OCR + LLM extraction kicks in',
    rawText: '[binary image data - 1 page, no text layer]',
    rawRows: null,
    ocrText: 'INVOICE\nVendor: Meridian Traders\nInvoice No: INV-2026-1041\nAmount: INR 48,200\nDate: 18 Nov 2026\nEmail: billing@meridian.in',
    ocrRow: { invoice_no: 'INV-2026-1041', vendor: 'Meridian Traders', amount: '48,200', date: '18 Nov 2026', email: 'billing@meridian.in' },
    needsOcr: true,
  },
  {
    id: 'json',
    name: 'vendor-export.json',
    kind: 'json',
    note: 'API export: camelCase keys, string amounts, one bad email quarantined',
    rawText: '[\n  { "invoiceNumber": "INV-1041", "vendorName": "Meridian Traders", "amount": "48200", "date": "2026-11-18", "email": "billing@meridian.in" },\n  { "invoiceNumber": "INV-1043", "vendorName": "Northstar Supplies", "amount": "9320.50", "date": "2026-11-22", "email": "not-an-email" }\n]',
    rawRows: [
      { invoiceNumber: 'INV-1041', vendorName: 'Meridian Traders', amount: '48200', date: '2026-11-18', email: 'billing@meridian.in' },
      { invoiceNumber: 'INV-1043', vendorName: 'Northstar Supplies', amount: '9320.50', date: '2026-11-22', email: 'not-an-email' },
    ],
    needsOcr: false,
  },
];

function cleanHeaders(row: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(row)) {
    const key = k.trim().toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '') || 'unnamed_field';
    out[key] = v;
  }
  return out;
}

function parseFlexibleDate(raw: string): string | null {
  const s = raw.trim();
  if (!s) return null;
  const dmy = /^(\d{2})[-/](\d{2})[-/](\d{4})$/.exec(s);
  const candidate = dmy ? `${dmy[3]}-${dmy[2]}-${dmy[1]}T00:00:00Z` : s;
  const d = new Date(candidate);
  return Number.isNaN(d.getTime()) ? null : d.toISOString().slice(0, 10);
}

function coerce(key: string, v: unknown): unknown {
  if (v === null || v === undefined || String(v).trim() === '') return null;
  if (/(amount|price|total|quantity|qty|count|salary|cost|balance)/i.test(key)) {
    const cleaned = String(v).trim().replace(/[$€£₹,\s]/g, '');
    if (!cleaned) return null;
    const n = Number(cleaned);
    return Number.isFinite(n) ? n : null;
  }
  if (/(^|_)(date|time)(_|$)|_at$/i.test(key)) return parseFlexibleDate(String(v));
  if (/e-?mail/i.test(key)) return String(v).trim().toLowerCase();
  return typeof v === 'string' ? v.trim() : v;
}

function normalizeRowsDemo(raw: Record<string, unknown>[]) {
  const log: { label: string; detail: string }[] = [];
  let rows = raw.map(cleanHeaders);
  log.push({ label: 'Headers cleaned to snake_case', detail: Object.keys(rows[0] ?? {}).join(', ') });

  const nonEmpty = rows.filter((r) => Object.values(r).some((v) => v !== null && v !== undefined && String(v).trim() !== ''));
  if (nonEmpty.length < rows.length) {
    log.push({ label: 'Empty rows dropped', detail: `${rows.length - nonEmpty.length} row(s) removed` });
  }
  rows = nonEmpty.map((r) => {
    const o: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(r)) o[k] = coerce(k, v);
    return o;
  });
  log.push({ label: 'Types coerced (amount, date, email)', detail: 'amount strings to numbers, dates to ISO YYYY-MM-DD, emails lowercased' });

  const seen = new Set<string>();
  const deduped: Record<string, unknown>[] = [];
  for (const r of rows) {
    const k = JSON.stringify(r);
    if (!seen.has(k)) {
      seen.add(k);
      deduped.push(r);
    }
  }
  if (deduped.length < rows.length) {
    log.push({ label: 'Duplicates removed', detail: `${rows.length - deduped.length} duplicate row(s) removed` });
  }

  const valid: Record<string, unknown>[] = [];
  const quarantined: { row: Record<string, unknown>; reason: string }[] = [];
  for (const r of deduped) {
    const email = r.email;
    if (typeof email === 'string' && !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) {
      quarantined.push({ row: r, reason: 'email: invalid email' });
    } else {
      valid.push(r);
    }
  }
  if (quarantined.length > 0) {
    log.push({ label: 'Validation quarantined bad rows', detail: `${quarantined.length} row(s) moved to quarantined_records` });
  }
  return { rows: valid, quarantined, log };
}

function Packet({ x, active }: { x: number; active?: boolean }) {
  return (
    <div className="pe-packet-track">
      <div className="pe-packet-dot" style={{ left: `calc(${x}% - 8px)` }}>
        {active && <div className="pe-packet-ping" />}
      </div>
    </div>
  );
}

// ---------- Readable Value & Document Block Renderers ----------

function TypedCell({ value }: { value: unknown }) {
  if (value === null || value === undefined || value === '') {
    return <span className="pe-null">null</span>;
  }
  if (typeof value === 'boolean') {
    return (
      <span className={`pe-val-pill ${value ? 'bool-true' : 'bool-false'}`}>
        {String(value)}
      </span>
    );
  }
  if (typeof value === 'number') {
    return <span className="pe-val-num">{Number.isFinite(value) ? value.toLocaleString() : 'NaN'}</span>;
  }
  if (typeof value === 'string') {
    if (/^\d{4}-\d{2}-\d{2}T/.test(value)) {
      return <span className="pe-val-pill date">{value.slice(0, 10)}</span>;
    }
    if (/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(value)) {
      return <span className="pe-val-email">{value}</span>;
    }
    return <span>{value}</span>;
  }
  return <code className="pe-val-json">{JSON.stringify(value)}</code>;
}

function ReadableDocumentBlock({ block }: { block: ParsedBlock }) {
  if (block.kind === 'heading' && block.text) {
    return <div className={`pe-doc-heading level-${Math.min(3, block.level ?? 2)}`}>{block.text}</div>;
  }
  if (block.kind === 'table' && (block.header?.length || block.rows?.length)) {
    return (
      <div className="pe-table-wrap" style={{ margin: '0.5rem 0' }}>
        <table className="pe-table">
          {block.header && block.header.length > 0 && (
            <thead>
              <tr>
                {block.header.map((h, i) => <th key={i}>{h}</th>)}
              </tr>
            </thead>
          )}
          <tbody>
            {(block.rows ?? []).map((row, ri) => (
              <tr key={ri}>
                {row.map((cell, ci) => <td key={ci}>{cell}</td>)}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    );
  }
  if (block.kind === 'list_item' && block.text) {
    return <div className="pe-doc-list-item">• {block.text}</div>;
  }
  if ((block.kind === 'code' || block.kind === 'grid_fallback') && block.lines?.length) {
    return <pre className="pe-code">{block.lines.join('\n')}</pre>;
  }
  if (block.text) {
    return <p className="pe-doc-para">{block.text}</p>;
  }
  return null;
}

function ReadableKeyValueCard({ record, title }: { record: Record<string, unknown>; title?: string }) {
  const entries = Object.entries(record);
  if (entries.length === 0) return null;
  return (
    <div className="pe-kv-card">
      {title && <div className="pe-kv-title">{title}</div>}
      <div className="pe-kv-grid">
        {entries.map(([k, v]) => (
          <div key={k} className="pe-kv-item">
            <div className="pe-kv-key">{k}</div>
            <div className="pe-kv-val"><TypedCell value={v} /></div>
          </div>
        ))}
      </div>
    </div>
  );
}

function ParserNormalizedShowcase({ liveData, isInFlight }: { liveData: LiveFilePipeline; isInFlight: boolean }) {
  const [viewMode, setViewMode] = useState<'readable' | 'json'>('readable');
  const [showAllRows, setShowAllRows] = useState(false);
  const [expandFull, setExpandFull] = useState(false);
  const [copied, setCopied] = useState(false);

  // Build unified snapshot even for older files uploaded before parsed_json existed.
  const snapshot: ParsedJsonSnapshot = liveData.parsedJson ?? {
    detected: liveData.file.mimeType,
    parser: liveData.document
      ? {
          kind: 'document',
          totalChars: liveData.document.totalChars,
          text: liveData.document.content,
          meta: { pageCount: liveData.document.pageCount },
        }
      : {
          kind: 'records',
          totalRows: liveData.records.length,
          headers: Array.from(new Set(liveData.records.flatMap((r) => Object.keys(r.data)))),
          rows: liveData.records.map((r) => r.data),
        },
    normalized: liveData.document
      ? {
          kind: 'document',
          totalChars: liveData.document.totalChars,
          text: liveData.document.content,
        }
      : {
          kind: 'records',
          validCount: liveData.records.length,
          quarantinedCount: liveData.quarantined.length,
          rows: liveData.records.map((r) => r.data),
          quarantined: liveData.quarantined.map((q) => ({
            rowNumber: q.rowNumber,
            row: q.data,
            issues: q.reasons,
          })),
        },
  };

  const unifiedJson = {
    file: liveData.file,
    ...snapshot,
  };

  const rawRows = snapshot.parser.rows ?? [];
  const rawHeaders =
    snapshot.parser.headers && snapshot.parser.headers.length > 0
      ? snapshot.parser.headers
      : Array.from(new Set(rawRows.flatMap((r) => Object.keys(r))));

  const normRows =
    snapshot.normalized.rows && snapshot.normalized.rows.length > 0
      ? snapshot.normalized.rows
      : liveData.records.map((r) => r.data);
  const normHeaders = Array.from(new Set(normRows.flatMap((r) => Object.keys(r))));
  const normQuarantined =
    snapshot.normalized.quarantined && snapshot.normalized.quarantined.length > 0
      ? snapshot.normalized.quarantined
      : liveData.quarantined.map((q) => ({ rowNumber: q.rowNumber, row: q.data, issues: q.reasons }));

  const mappings = snapshot.normalized.headerMappings ?? [];
  const ocrBackend = snapshot.parser.meta?.ocrBackend as string | undefined;
  const fallbackUsed = Boolean(snapshot.parser.meta?.ocrFallbackUsed);

  async function handleCopyJson() {
    try {
      await navigator.clipboard.writeText(JSON.stringify(unifiedJson, null, 2));
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1800);
    } catch {
      // clipboard blocked
    }
  }

  function handleDownloadJson() {
    const blob = new Blob([JSON.stringify(unifiedJson, null, 2)], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `${liveData.file.filename.replace(/[^a-z0-9._-]+/gi, '_')}.parsed.json`;
    a.click();
    URL.revokeObjectURL(url);
  }

  return (
    <div className="pe-card">
      <div className="pe-card-head pe-showcase-head">
        <div>
          <h3 className="pe-card-title">Parser &amp; Normalized Output</h3>
          <p className="pe-card-desc">
            Compare what the parser extracted from the file vs. the cleaned, typed output stored in PostgreSQL.
          </p>
        </div>
        <div className="pe-showcase-actions">
          <div className="pe-toggle-row" style={{ marginBottom: 0 }}>
            <button
              type="button"
              className={`pe-pill ${viewMode === 'readable' ? 'active' : ''}`}
              onClick={() => setViewMode('readable')}
            >
              Readable View
            </button>
            <button
              type="button"
              className={`pe-pill ${viewMode === 'json' ? 'active' : ''}`}
              onClick={() => setViewMode('json')}
            >
              JSON View
            </button>
          </div>
          <button type="button" className="pe-pill" onClick={() => setExpandFull((v) => !v)}>
            {expandFull ? 'Compact Height' : 'Expand Full'}
          </button>
          <button type="button" className="pe-pill" onClick={() => void handleCopyJson()}>
            {copied ? 'Copied!' : 'Copy JSON'}
          </button>
          <button type="button" className="pe-pill" onClick={handleDownloadJson}>
            Download .json
          </button>
        </div>
      </div>

      <div className="pe-card-body">
        {/* Quick at-a-glance KPI chips */}
        <div className="pe-summary-strip">
          <span className="badge-liquid info">Type: {String(snapshot.detected).toUpperCase()}</span>
          {ocrBackend && (
            <span className={`badge-liquid ${fallbackUsed ? 'warning' : 'success'}`}>
              OCR: {ocrBackend}{fallbackUsed ? ' (fallback)' : ''}
            </span>
          )}
          {snapshot.parser.kind === 'records' ? (
            <span className="badge-liquid default">Parsed: {snapshot.parser.totalRows ?? rawRows.length} raw row(s)</span>
          ) : (
            <span className="badge-liquid default">
              Parsed: {snapshot.parser.totalChars ?? snapshot.parser.text?.length ?? 0} chars
              {snapshot.parser.pages ? ` • ${snapshot.parser.pages.length} page(s)` : ''}
            </span>
          )}
          {snapshot.normalized.kind === 'records' && (
            <>
              <span className="badge-liquid success">Valid: {snapshot.normalized.validCount ?? normRows.length}</span>
              {(snapshot.normalized.dropped ?? 0) > 0 && (
                <span className="badge-liquid warning">Dropped: {snapshot.normalized.dropped}</span>
              )}
              {(snapshot.normalized.fuzzyRemoved ?? 0) > 0 && (
                <span className="badge-liquid warning">Fuzzy deduped: {snapshot.normalized.fuzzyRemoved}</span>
              )}
              {(snapshot.normalized.quarantinedCount ?? normQuarantined.length) > 0 && (
                <span className="badge-liquid danger">
                  Quarantined: {snapshot.normalized.quarantinedCount ?? normQuarantined.length}
                </span>
              )}
            </>
          )}
        </div>

        {/* Column rename & inferred type mapping chips */}
        {mappings.length > 0 && viewMode === 'readable' && (
          <div className="pe-mapping-bar">
            <div className="pe-io-label">Field Cleaning &amp; Inferred Types</div>
            <div className="pe-mapping-chips">
              {mappings.map((m, idx) => (
                <span key={idx} className="pe-mapping-chip">
                  {m.raw !== m.normalized ? (
                    <>
                      <span className="pe-map-raw">{m.raw}</span>
                      <span className="pe-map-arrow">→</span>
                      <strong className="pe-map-norm">{m.normalized}</strong>
                    </>
                  ) : (
                    <strong className="pe-map-norm">{m.normalized}</strong>
                  )}
                  <span className={`pe-type-tag type-${m.type}`}>{m.type}</span>
                </span>
              ))}
            </div>
          </div>
        )}

        {isInFlight ? (
          <div className="pe-placeholder">Processing file in worker — outputs will appear automatically…</div>
        ) : viewMode === 'readable' ? (
          <div className="pe-compare-grid">
            {/* LEFT: RAW PARSER OUTPUT */}
            <div className="pe-compare-pane">
              <div className="pe-pane-header raw">
                <span>1. Raw Parser Output</span>
                <span className="pe-pane-sub">Before normalization</span>
              </div>
              <div className="pe-pane-body" style={expandFull ? { maxHeight: 'none' } : undefined}>
                {snapshot.parser.kind === 'records' ? (
                  rawRows.length > 0 ? (
                    <>
                      <div className="pe-table-wrap">
                        <table className="pe-table">
                          <thead>
                            <tr>
                              <th>#</th>
                              {rawHeaders.map((h) => <th key={h}>{h}</th>)}
                            </tr>
                          </thead>
                          <tbody>
                            {(showAllRows ? rawRows : rawRows.slice(0, 50)).map((row, idx) => (
                              <tr key={idx}>
                                <td>{idx + 1}</td>
                                {rawHeaders.map((h) => (
                                  <td key={h}>
                                    {row[h] === null || row[h] === undefined || row[h] === ''
                                      ? <span className="pe-null">empty</span>
                                      : fmtCell(row[h])}
                                  </td>
                                ))}
                              </tr>
                            ))}
                          </tbody>
                        </table>
                      </div>
                      {rawRows.length > 50 && (
                        <button
                          type="button"
                          className="pe-pill"
                          style={{ marginTop: '0.6rem' }}
                          onClick={() => setShowAllRows((v) => !v)}
                        >
                          {showAllRows ? 'Show first 50 rows' : `Show all ${rawRows.length} raw rows`}
                        </button>
                      )}
                    </>
                  ) : (
                    <div className="pe-placeholder">No raw rows extracted.</div>
                  )
                ) : (
                  <div className="pe-doc-view">
                    {snapshot.parser.pages && snapshot.parser.pages.length > 0 ? (
                      snapshot.parser.pages.map((pg) => (
                        <div key={pg.page} className="pe-doc-page">
                          <div className="pe-doc-page-label">
                            Page {pg.page}{pg.chars !== undefined ? ` • ${pg.chars.toLocaleString()} chars` : ''}
                          </div>
                          {pg.blocks && pg.blocks.length > 0 ? (
                            pg.blocks.map((b, bi) => <ReadableDocumentBlock key={bi} block={b} />)
                          ) : (
                            <div className="pe-doc-text">{pg.text || '(empty page)'}</div>
                          )}
                        </div>
                      ))
                    ) : (
                      <div className="pe-doc-text">
                        {liveData.document?.content && liveData.document.content.length > (snapshot.parser.text?.length ?? 0)
                          ? liveData.document.content
                          : snapshot.parser.ocrText || snapshot.parser.text || '(no text extracted)'}
                      </div>
                    )}
                    {snapshot.parser.llmExtracted && (
                      <ReadableKeyValueCard
                        title="LLM Structured Extraction (raw)"
                        record={snapshot.parser.llmExtracted}
                      />
                    )}
                  </div>
                )}
              </div>
            </div>

            {/* RIGHT: NORMALIZED OUTPUT */}
            <div className="pe-compare-pane">
              <div className="pe-pane-header norm">
                <span>2. Normalized Output</span>
                <span className="pe-pane-sub">Cleaned, typed &amp; validated</span>
              </div>
              <div className="pe-pane-body" style={expandFull ? { maxHeight: 'none' } : undefined}>
                {snapshot.normalized.kind === 'records' ? (
                  <div className="pe-steps-out">
                    {normRows.length === 1 ? (
                      <ReadableKeyValueCard title="Normalized Record" record={normRows[0]} />
                    ) : normRows.length > 1 ? (
                      <>
                        <div className="pe-table-wrap">
                          <table className="pe-table">
                            <thead>
                              <tr>
                                <th>#</th>
                                {normHeaders.map((h) => <th key={h}>{h}</th>)}
                              </tr>
                            </thead>
                            <tbody>
                              {(showAllRows ? normRows : normRows.slice(0, 50)).map((row, idx) => (
                                <tr key={idx}>
                                  <td>{idx + 1}</td>
                                  {normHeaders.map((h) => (
                                    <td key={h}><TypedCell value={row[h]} /></td>
                                  ))}
                                </tr>
                              ))}
                            </tbody>
                          </table>
                        </div>
                        {normRows.length > 50 && (
                          <button
                            type="button"
                            className="pe-pill"
                            style={{ marginTop: '0.6rem', alignSelf: 'flex-start' }}
                            onClick={() => setShowAllRows((v) => !v)}
                          >
                            {showAllRows ? 'Show first 50 rows' : `Show all ${normRows.length} normalized rows`}
                          </button>
                        )}
                      </>
                    ) : (
                      <div className="pe-placeholder">
                        0 new normalized rows saved
                        {(snapshot.normalized.fuzzyRemoved ?? 0) > 0
                          ? ` (${snapshot.normalized.fuzzyRemoved} matched existing records via fuzzy dedupe).`
                          : '.'}
                      </div>
                    )}

                    {normQuarantined.length > 0 && (
                      <div style={{ marginTop: '0.5rem' }}>
                        <div className="pe-table-caption" style={{ color: '#b45309' }}>
                          Quarantined ({normQuarantined.length})
                        </div>
                        {(showAllRows ? normQuarantined : normQuarantined.slice(0, 25)).map((q, qi) => (
                          <div key={qi} className="pe-quarantine-card">
                            <div className="pe-quarantine-reasons">
                              <span className="pe-quarantine-row">Row #{q.rowNumber ?? qi + 1}</span>
                              {q.issues.map((iss, ii) => (
                                <span key={ii} className="pe-reason-chip">
                                  {iss.field}: {iss.message}
                                </span>
                              ))}
                            </div>
                            <div className="pe-quarantine-data">
                              {Object.entries(q.row).map(([k, v]) => (
                                <span key={k} className="pe-q-field">
                                  <strong>{k}:</strong> {fmtCell(v) || 'null'}
                                </span>
                              ))}
                            </div>
                          </div>
                        ))}
                      </div>
                    )}
                  </div>
                ) : (
                  <div className="pe-doc-view">
                    <div className="pe-doc-meta-box">
                      Stored full document ({(liveData.document?.totalChars ?? snapshot.normalized.totalChars ?? 0).toLocaleString()} chars)
                      {liveData.document?.chunkCount
                        ? ` indexed across ${liveData.document.chunkCount} searchable pgvector chunk(s)`
                        : ' with 768-dim vector embedding'}{' '}
                      for Semantic Search &amp; RAG.
                    </div>
                    <div className="pe-doc-text">
                      {liveData.document?.content || snapshot.normalized.text || '(empty document)'}
                    </div>
                  </div>
                )}
              </div>
            </div>
          </div>
        ) : (
          /* JSON VIEW */
          <div className="pe-compare-grid">
            <div className="pe-compare-pane">
              <div className="pe-pane-header raw">
                <span>Parser Output (JSON)</span>
              </div>
              <div className="pe-pane-body">
                <pre className="pe-code" style={{ maxHeight: 420 }}>
                  {JSON.stringify(snapshot.parser, null, 2)}
                </pre>
              </div>
            </div>
            <div className="pe-compare-pane">
              <div className="pe-pane-header norm">
                <span>Normalized Output (JSON)</span>
              </div>
              <div className="pe-pane-body">
                <pre className="pe-code" style={{ maxHeight: 420 }}>
                  {JSON.stringify(snapshot.normalized, null, 2)}
                </pre>
              </div>
            </div>
          </div>
        )}
      </div>
    </div>
  );
}

// ---------- Live Uploaded File Pipeline View ----------

function LivePipelineView({
  uploads,
  focusFile,
}: {
  uploads: PipelineUploadSummary[];
  focusFile: { id: number; nonce: number } | null;
}) {
  const recentUploads = useMemo(() => {
    const top = uploads.slice(0, 12);
    if (focusFile && !top.some((u) => Number(u.id) === focusFile.id)) {
      const match = uploads.find((u) => Number(u.id) === focusFile.id);
      if (match) return [match, ...top];
    }
    return top;
  }, [uploads, focusFile]);

  const defaultId = focusFile?.id ?? (recentUploads[0] ? Number(recentUploads[0].id) : null);

  const [selectedFileId, setSelectedFileId] = useState<number | null>(defaultId);
  const [liveData, setLiveData] = useState<LiveFilePipeline | null>(null);
  const [selectedStageIdx, setSelectedStageIdx] = useState<number | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');

  // Auto-select any newly uploaded file or file opened from DB Search immediately.
  useEffect(() => {
    if (focusFile !== null) {
      setSelectedFileId(focusFile.id);
      setSelectedStageIdx(null);
    }
  }, [focusFile]);

  // If nothing selected yet and uploads arrive, pick the newest upload.
  useEffect(() => {
    if (selectedFileId === null && recentUploads.length > 0) {
      setSelectedFileId(Number(recentUploads[0].id));
    }
  }, [selectedFileId, recentUploads]);

  async function fetchFilePipeline(fileId: number, silent = false) {
    if (!silent) setLoading(true);
    try {
      const res = await fetch(`/api/admin/pipeline/file/${fileId}`);
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const data = (await res.json()) as LiveFilePipeline;
      setLiveData(data);
      setError('');
    } catch (err) {
      setError(`Could not load pipeline for file #${fileId}: ${String(err)}`);
    } finally {
      if (!silent) setLoading(false);
    }
  }

  useEffect(() => {
    if (selectedFileId === null) return;
    void fetchFilePipeline(selectedFileId, false);
  }, [selectedFileId]);

  const isInFlight =
    liveData !== null &&
    liveData.file.id === selectedFileId &&
    (liveData.file.status === 'queued' || liveData.file.status === 'processing');

  // Also keep polling briefly if selectedFileId was just uploaded and liveData hasn't caught up yet.
  const waitingForMatch = selectedFileId !== null && liveData?.file.id !== selectedFileId;

  useEffect(() => {
    if (selectedFileId === null || (!isInFlight && !waitingForMatch)) return;
    const timer = window.setInterval(() => {
      void fetchFilePipeline(selectedFileId, true);
    }, 900);
    return () => window.clearInterval(timer);
  }, [selectedFileId, isInFlight, waitingForMatch]);

  if (recentUploads.length === 0 && selectedFileId === null) {
    return (
      <div className="pe-card" style={{ padding: '2.5rem', textAlign: 'center' }}>
        <p className="pe-muted">
          No uploaded files yet. Drop a file in the upload box above to watch it move through the live pipeline in real time.
        </p>
      </div>
    );
  }

  const allStages = liveData?.stages ?? [];
  // Only showcase stages actually used in processing this file; hide skipped and unused stages.
  const stages = allStages.filter((s) => s.status !== 'skipped' && s.status !== 'pending');
  const hiddenCount = Math.max(0, allStages.length - stages.length);
  const runningIdx = stages.findIndex((s) => s.status === 'running');
  let lastCompletedIdx = 0;
  stages.forEach((s, idx) => {
    if (s.status === 'done' || s.status === 'failed') {
      lastCompletedIdx = idx;
    }
  });
  const activePacketIdx = runningIdx >= 0 ? runningIdx : lastCompletedIdx;
  const packetX = stages.length > 1 ? (activePacketIdx / (stages.length - 1)) * 100 : 0;

  const autoIdx = runningIdx >= 0 ? runningIdx : lastCompletedIdx;
  const viewingIdx = selectedStageIdx !== null && selectedStageIdx < stages.length ? selectedStageIdx : autoIdx;
  const currentStage = stages[viewingIdx] ?? null;

  const recordHeaders = liveData
    ? Array.from(new Set(liveData.records.flatMap((r) => Object.keys(r.data))))
    : [];

  return (
    <div className="pe-root">
      {/* Real uploaded file selector */}
      <div className="pe-samples">
        {recentUploads.map((u) => {
          const id = Number(u.id);
          const isSelected = selectedFileId === id;
          return (
            <button
              type="button"
              key={u.id}
              onClick={() => {
                setSelectedFileId(id);
                setSelectedStageIdx(null);
              }}
              className={`pe-sample-btn ${isSelected ? 'active' : ''}`}
            >
              <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '0.5rem' }}>
                <span className="pe-sample-name" title={u.filename} style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                  #{u.id} {u.filename}
                </span>
                <span className={`badge-liquid ${badgeClassForStatus(u.status)}`} style={{ padding: '0.15rem 0.55rem', fontSize: '0.7rem' }}>
                  {u.status}
                </span>
              </div>
              <div className="pe-sample-note">
                {u.mime_type} • {Number(u.record_count) || 0} rows
                {Number(u.quarantined_count ?? 0) > 0 ? ` • ${u.quarantined_count} quarantined` : ''}
              </div>
            </button>
          );
        })}
      </div>

      {/* Live status bar */}
      {liveData && (
        <div className="pe-controls">
          <button
            type="button"
            className="btn-liquid btn-liquid-secondary"
            onClick={() => { if (selectedFileId !== null) void fetchFilePipeline(selectedFileId, false); }}
            disabled={loading}
          >
            <ResetIcon size={14} /> {loading ? 'Refreshing…' : 'Refresh stages'}
          </button>
          <span className={`badge-liquid ${badgeClassForStatus(liveData.file.status)}`}>
            file #{liveData.file.id} • status = {liveData.file.status}
          </span>
          <span className="badge-liquid default">
            {stages.length} {stages.length === 1 ? 'stage' : 'stages'} used
            {hiddenCount > 0 ? ` (${hiddenCount} hidden)` : ''}
          </span>
          {isInFlight && (
            <span className="badge-liquid info">Live polling…</span>
          )}
          {liveData.file.error && (
            <span className="badge-liquid danger">{liveData.file.error}</span>
          )}
        </div>
      )}

      {error && (
        <div className="toast-liquid error" style={{ position: 'static', bottom: 'auto', right: 'auto' }}>
          {error}
        </div>
      )}

      {/* Visual live stage pipeline */}
      {stages.length > 0 && (
        <div className="pe-card pe-visual">
          <Packet x={packetX} active={isInFlight || runningIdx >= 0} />
          <div className="pe-stages">
            {stages.map((st, i) => {
              const Icon = stageIconForKey(st.key);
              const isActive = st.status === 'running';
              const isDone = st.status === 'done';
              const isFailed = st.status === 'failed';
              const isSelected = viewingIdx === i;

              return (
                <React.Fragment key={st.key}>
                  <button
                    type="button"
                    onClick={() => setSelectedStageIdx(i)}
                    className={`pe-stage-btn ${
                      isActive ? 'active' : isFailed ? 'failed' : isDone ? 'done' : ''
                    } ${isSelected ? 'selected' : ''}`}
                    title={st.details ?? st.label}
                  >
                    <div
                      className={`pe-stage-icon ${
                        isActive ? 'active' : isFailed ? 'failed' : isDone ? 'done' : ''
                      }`}
                    >
                      {isDone ? <CheckIcon size={16} /> : isFailed ? <XIcon size={16} /> : <Icon size={16} />}
                    </div>
                    <span className="pe-stage-label">{st.label}</span>
                    {st.duration !== undefined && (
                      <span className="pe-stage-ms">{st.duration}ms</span>
                    )}
                  </button>
                  {i < stages.length - 1 && (
                    <div className="pe-stage-arrow">
                      <I size={14}><line x1="5" y1="12" x2="19" y2="12" /><polyline points="12 5 19 12 12 19" /></I>
                    </div>
                  )}
                </React.Fragment>
              );
            })}
          </div>
        </div>
      )}

      {/* Parser vs Normalized Readable & JSON Showcase */}
      {liveData && (
        <ParserNormalizedShowcase liveData={liveData} isInFlight={isInFlight} />
      )}

      {/* Stage detail + Live PostgreSQL state */}
      {liveData && (
        <div className="pe-grid">
          <div className="pe-card">
            <div className="pe-card-head">
              <h3 className="pe-card-title">
                Stage detail {currentStage ? `— ${currentStage.label}` : ''}
              </h3>
              {currentStage && (
                <p className="pe-card-desc">
                  {STAGE_DESCRIPTIONS[currentStage.key] ?? 'Backend processing stage'}
                </p>
              )}
            </div>
            <div className="pe-card-body">
              {currentStage ? (
                <div className="pe-steps-out">
                  <div style={{ display: 'flex', alignItems: 'center', gap: '0.5rem', flexWrap: 'wrap' }}>
                    <span className={`badge-liquid ${badgeClassForStatus(currentStage.status)}`}>
                      {currentStage.status}
                    </span>
                    {currentStage.duration !== undefined && (
                      <span className="badge-liquid default">{currentStage.duration}ms</span>
                    )}
                  </div>
                  <div className="pe-io-block" style={{ marginTop: '0.5rem' }}>
                    <div className="pe-io-label">Worker / API output</div>
                    <pre className="pe-code">
                      {currentStage.details || (currentStage.status === 'pending' ? 'Waiting for worker…' : 'Completed')}
                    </pre>
                  </div>
                  <div className="pe-io-block">
                    <div className="pe-io-label">Stages used in processing</div>
                    <pre className="pe-code">
                      {JSON.stringify(
                        stages.map((s) => ({
                          stage: s.key,
                          status: s.status,
                          ...(s.duration !== undefined ? { ms: s.duration } : {}),
                          ...(s.details ? { details: s.details } : {}),
                        })),
                        null,
                        2,
                      )}
                    </pre>
                  </div>
                </div>
              ) : (
                <p className="pe-muted">Click any stage above to inspect its status and output.</p>
              )}
            </div>
          </div>

          <div className="pe-card">
            <div className="pe-card-head">
              <h3 className="pe-card-title">PostgreSQL (live)</h3>
            </div>
            <div className="pe-card-body">
              <div className="pe-table-section">
                <div className="pe-table-caption">uploaded_files</div>
                <div className="pe-table-wrap">
                  <table className="pe-table">
                    <thead>
                      <tr>
                        <th>id</th>
                        <th>filename</th>
                        <th>size</th>
                        <th>status</th>
                      </tr>
                    </thead>
                    <tbody>
                      <tr>
                        <td>{liveData.file.id}</td>
                        <td>{liveData.file.filename}</td>
                        <td>{liveData.file.sizeBytes} B</td>
                        <td>
                          <span className={`badge-liquid ${badgeClassForStatus(liveData.file.status)}`}>
                            {liveData.file.status}
                          </span>
                        </td>
                      </tr>
                    </tbody>
                  </table>
                </div>
              </div>

              {liveData.document && (
                <div className="pe-table-section">
                  <div className="pe-table-caption">
                    document_text{' '}
                    <span className="pe-table-sub">
                      ({liveData.document.totalChars.toLocaleString()} chars
                      {liveData.document.pageCount ? `, ${liveData.document.pageCount} page(s)` : ''}
                      {liveData.document.chunkCount ? `, ${liveData.document.chunkCount} chunks` : ''})
                    </span>
                  </div>
                  <pre className="pe-code" style={{ maxHeight: 340 }}>{liveData.document.content}</pre>
                </div>
              )}

              {(!liveData.document || liveData.records.length > 0) && (
                <div className="pe-table-section">
                  <div className="pe-table-caption">
                    normalized_records{' '}
                    <span className="pe-table-sub">
                      ({liveData.records.length} of {liveData.totalFileRecords ?? liveData.records.length} for this file • {liveData.totalDbRecords} total in DB)
                    </span>
                  </div>
                  {liveData.records.length > 0 ? (
                    <div className="pe-table-wrap" style={{ maxHeight: 340, overflow: 'auto' }}>
                      <table className="pe-table">
                        <thead>
                          <tr>
                            <th>#</th>
                            {recordHeaders.map((h) => <th key={h}>{h}</th>)}
                          </tr>
                        </thead>
                        <tbody>
                          {liveData.records.map((r) => (
                            <tr key={r.rowNumber}>
                              <td>{r.rowNumber}</td>
                              {recordHeaders.map((h) => (
                                <td key={h}>
                                  {r.data[h] === null || r.data[h] === undefined
                                    ? <span className="pe-null">null</span>
                                    : fmtCell(r.data[h])}
                                </td>
                              ))}
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </div>
                  ) : (
                    <div className="pe-placeholder">
                      {isInFlight
                        ? 'Processing in worker — rows will appear here automatically…'
                        : '0 normalized rows stored for this file (rows may have been deduplicated against existing records or quarantined).'}
                    </div>
                  )}
                </div>
              )}

              {liveData.quarantined.length > 0 && (
                <div className="pe-table-section">
                  <div className="pe-table-caption">
                    quarantined_records <span className="pe-table-sub">({liveData.quarantined.length})</span>
                  </div>
                  <div className="pe-steps-out">
                    {liveData.quarantined.map((q, idx) => (
                      <div key={idx} className="pe-step-box" style={{ background: '#fffbeb', borderColor: '#fde68a' }}>
                        <div className="pe-step-title" style={{ color: '#92400e' }}>
                          Row #{q.rowNumber}: {q.reasons.map((r) => `${r.field}: ${r.message}`).join(', ')}
                        </div>
                        <div className="pe-step-detail" style={{ color: '#78350f', fontFamily: 'monospace' }}>
                          {JSON.stringify(q.data)}
                        </div>
                      </div>
                    ))}
                  </div>
                </div>
              )}
            </div>
          </div>
        </div>
      )}
    </div>
  );
}

// ---------- Interactive Demo Sample Simulator ----------

function DemoPipelineView() {
  const [sampleId, setSampleId] = useState('csv');
  const sample = SAMPLES.find((s) => s.id === sampleId)!;

  const stages = [
    { id: 'upload', name: 'Upload & Queue', icon: UploadIcon, desc: STAGE_DESCRIPTIONS.upload },
    { id: 'detect', name: 'Detect Type', icon: SearchIcon, desc: STAGE_DESCRIPTIONS.detect },
    ...(sample.needsOcr
      ? [
          { id: 'ocr', name: 'OCR', icon: SparkIcon, desc: STAGE_DESCRIPTIONS.ocr },
          { id: 'parse', name: 'LLM Extract', icon: ParserIcon, desc: STAGE_DESCRIPTIONS.extract },
        ]
      : [{ id: 'parse', name: 'Parse', icon: ParserIcon, desc: STAGE_DESCRIPTIONS.parse }]),
    { id: 'normalize', name: 'Normalize & Validate', icon: BroomIcon, desc: STAGE_DESCRIPTIONS.normalize },
    { id: 'save', name: 'Save to PostgreSQL', icon: DbIcon, desc: STAGE_DESCRIPTIONS.persist },
  ];

  const [step, setStep] = useState(-1);
  const [doneUpTo, setDoneUpTo] = useState(-1);
  const [selectedStage, setSelectedStage] = useState<number | null>(null);
  const [detailView, setDetailView] = useState<'both' | 'input' | 'output'>('both');
  const [savedRows, setSavedRows] = useState<Record<string, unknown>[]>([]);
  const [fileStatus, setFileStatus] = useState<'idle' | 'queued' | 'processing' | 'normalized'>('idle');
  const timers = useRef<ReturnType<typeof setTimeout>[]>([]);

  const norm = sample.rawRows ? normalizeRowsDemo(sample.rawRows) : normalizeRowsDemo([sample.ocrRow!]);
  const running = step >= 0 && step < stages.length;

  function reset() {
    timers.current.forEach(clearTimeout);
    timers.current = [];
    setStep(-1);
    setDoneUpTo(-1);
    setSelectedStage(null);
    setSavedRows([]);
    setFileStatus('idle');
  }

  function run() {
    reset();
    setStep(0);
    setFileStatus('queued');
    stages.forEach((_, i) => {
      timers.current.push(setTimeout(() => {
        if (i === 1) setFileStatus('processing');
        setDoneUpTo(i);
      }, (i + 1) * 1100 - 400));
      timers.current.push(setTimeout(() => {
        if (i === stages.length - 1) {
          setSavedRows(norm.rows);
          setFileStatus('normalized');
          setStep(-1);
        } else {
          setStep(i + 1);
        }
      }, (i + 1) * 1100));
    });
  }

  useEffect(() => () => timers.current.forEach(clearTimeout), []);

  const packetX = running ? (step / (stages.length - 1)) * 100 : doneUpTo >= 0 ? 100 : 0;
  const viewing = selectedStage ?? (doneUpTo >= 0 ? doneUpTo : null);
  const safeViewing = viewing !== null && viewing < stages.length ? viewing : null;

  const detail = (() => {
    if (safeViewing === null) return null;
    const stageId = stages[safeViewing].id;
    if (safeViewing > doneUpTo) return { input: 'waiting...', output: null };
    if (stageId === 'upload') return { input: sample.name, output: { file: sample.name, status: 'queued' } };
    if (stageId === 'detect') return { input: `magic bytes + ${sample.name}`, output: { detected: sample.kind } };
    if (stageId === 'ocr') return { input: 'rendered page image (200 dpi)', output: sample.ocrText };
    if (stageId === 'parse') return { input: sample.needsOcr ? sample.ocrText : sample.rawText, output: sample.needsOcr ? [sample.ocrRow] : sample.rawRows };
    if (stageId === 'normalize') return { input: { rawRows: (sample.rawRows ?? [sample.ocrRow!]).length }, output: { rows: norm.rows, quarantined: norm.quarantined, steps: norm.log } };
    if (stageId === 'save') return { input: { rows: norm.rows.length, quarantined: norm.quarantined.length }, output: { status: 'normalized', saved: norm.rows.length } };
    return null;
  })();

  return (
    <div className="pe-root">
      <div className="pe-samples">
        {SAMPLES.map((s) => (
          <button
            type="button"
            key={s.id}
            onClick={() => { reset(); setSampleId(s.id); }}
            className={`pe-sample-btn ${sampleId === s.id ? 'active' : ''}`}
          >
            <div className="pe-sample-name">{s.name}</div>
            <div className="pe-sample-note">{s.note}</div>
          </button>
        ))}
      </div>

      <div className="pe-controls">
        <button type="button" onClick={run} disabled={running} className="btn-liquid">
          <PlayIcon size={14} /> {running ? 'Running…' : 'Run sample simulation'}
        </button>
        <button type="button" onClick={reset} className="btn-liquid btn-liquid-secondary">
          <ResetIcon size={14} /> Reset
        </button>
        {fileStatus !== 'idle' && (
          <span className={`badge-liquid ${badgeClassForStatus(fileStatus)}`}>
            simulated status = {fileStatus}
          </span>
        )}
      </div>

      <div className="pe-card pe-visual">
        <Packet x={packetX} active={running} />
        <div className="pe-stages">
          {stages.map((st, i) => {
            const isDone = i <= doneUpTo;
            const isActive = running && step === i;
            const Icon = st.icon;
            return (
              <React.Fragment key={st.id}>
                <button
                  type="button"
                  onClick={() => setSelectedStage(i)}
                  className={`pe-stage-btn ${isActive ? 'active' : isDone ? 'done' : ''} ${selectedStage === i ? 'selected' : ''}`}
                >
                  <div className={`pe-stage-icon ${isActive ? 'active' : isDone ? 'done' : ''}`}>
                    {isDone && !isActive ? <CheckIcon size={16} /> : <Icon size={16} />}
                  </div>
                  <span className="pe-stage-label">{st.name}</span>
                </button>
                {i < stages.length - 1 && (
                  <div className="pe-stage-arrow">
                    <I size={14}><line x1="5" y1="12" x2="19" y2="12" /><polyline points="12 5 19 12 12 19" /></I>
                  </div>
                )}
              </React.Fragment>
            );
          })}
        </div>
      </div>

      <div className="pe-grid">
        <div className="pe-card">
          <div className="pe-card-head">
            <h3 className="pe-card-title">
              Stage detail {safeViewing !== null ? `— ${stages[safeViewing].name}` : '(click any stage)'}
            </h3>
            {safeViewing !== null && <p className="pe-card-desc">{stages[safeViewing].desc}</p>}
          </div>
          <div className="pe-card-body">
            {detail ? (
              <div>
                <div className="pe-toggle-row">
                  {(['both', 'input', 'output'] as const).map((v) => (
                    <button
                      type="button"
                      key={v}
                      onClick={() => setDetailView(v)}
                      className={`pe-pill ${detailView === v ? 'active' : ''}`}
                    >
                      {v[0].toUpperCase() + v.slice(1)}
                    </button>
                  ))}
                </div>
                {(detailView === 'both' || detailView === 'input') && (
                  <div className="pe-io-block">
                    <div className="pe-io-label">Input</div>
                    <pre className="pe-code">
                      {typeof detail.input === 'string' ? detail.input : JSON.stringify(detail.input, null, 2)}
                    </pre>
                  </div>
                )}
                {(detailView === 'both' || detailView === 'output') && (
                  <div className="pe-io-block">
                    <div className="pe-io-label">Output</div>
                    {detail.output ? (
                      <pre className="pe-code">
                        {typeof detail.output === 'string' ? detail.output : JSON.stringify(detail.output, null, 2)}
                      </pre>
                    ) : (
                      <p className="pe-muted">No output yet — run the simulation.</p>
                    )}
                  </div>
                )}
              </div>
            ) : (
              <p className="pe-muted">Run the sample simulation or switch to Live Uploads to inspect real files.</p>
            )}
          </div>
        </div>

        <div className="pe-card">
          <div className="pe-card-head">
            <h3 className="pe-card-title">PostgreSQL (simulated)</h3>
          </div>
          <div className="pe-card-body">
            {savedRows.length > 0 ? (
              <div className="pe-table-wrap">
                <table className="pe-table">
                  <thead>
                    <tr>
                      {Object.keys(savedRows[0]).map((c) => <th key={c}>{c}</th>)}
                    </tr>
                  </thead>
                  <tbody>
                    {savedRows.map((r, i) => (
                      <tr key={i}>
                        {Object.values(r).map((v, j) => (
                          <td key={j}>{v === null ? <span className="pe-null">null</span> : String(v)}</td>
                        ))}
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            ) : (
              <div className="pe-placeholder">
                Rows appear here when the sample simulation reaches Save.
              </div>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}

// ---------- Main Component ----------

export default function PipelineExplorer({
  uploads = [],
  focusFile = null,
}: {
  uploads?: PipelineUploadSummary[];
  focusFile?: { id: number; nonce: number } | null;
}) {
  const [mode, setMode] = useState<'live' | 'demo'>(uploads.length > 0 || focusFile !== null ? 'live' : 'demo');

  // Whenever a new file is uploaded or opened from DB Search, switch to Live mode immediately.
  useEffect(() => {
    if (focusFile !== null) {
      setMode('live');
    }
  }, [focusFile]);

  // If uploads load after mount and we had no uploads yet, default to Live mode.
  const initializedFromUploads = useRef(false);
  useEffect(() => {
    if (!initializedFromUploads.current && uploads.length > 0) {
      initializedFromUploads.current = true;
      setMode('live');
    }
  }, [uploads.length]);

  return (
    <div className="pe-root">
      <header className="pe-header" style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start', flexWrap: 'wrap', gap: '0.75rem' }}>
        <div>
          <h2 className="pe-title">Pipeline Explorer</h2>
          <p className="pe-subtitle">
            {mode === 'live'
              ? 'Tracking real uploaded files through every backend worker stage and PostgreSQL table in real time.'
              : 'Interactive offline sandbox with sample files. Upload a file above to automatically track it live.'}
          </p>
        </div>
        <div className="pe-toggle-row" style={{ marginBottom: 0 }}>
          <button
            type="button"
            className={`pe-pill ${mode === 'live' ? 'active' : ''}`}
            onClick={() => setMode('live')}
          >
            Live Uploads ({uploads.length})
          </button>
          <button
            type="button"
            className={`pe-pill ${mode === 'demo' ? 'active' : ''}`}
            onClick={() => setMode('demo')}
          >
            Demo Samples
          </button>
        </div>
      </header>

      {mode === 'live' ? (
        <LivePipelineView uploads={uploads} focusFile={focusFile} />
      ) : (
        <DemoPipelineView />
      )}
    </div>
  );
}
