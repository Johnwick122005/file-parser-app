import { useEffect, useMemo, useRef, useState, type FormEvent, Fragment } from 'react';
import PipelineExplorer from './PipelineExplorer';
import MonitorDashboard from './MonitorDashboard';
import DatabaseSearchPanel from './DatabaseSearchPanel';

interface UploadRow {
  id: string;
  filename: string;
  mime_type: string;
  size_bytes: string;
  status: string;
  error: string | null;
  created_at: string;
  record_count: string;
  quarantined_count?: string;
}

interface StoredRow {
  kind: 'record' | 'quarantined';
  row_number: number;
  data: Record<string, unknown>;
  reasons: Array<{ field: string; message: string }> | null;
}

interface PreviewResponse {
  detected: string;
  kind: 'records' | 'document';
  extracted: boolean;
  headers: string[];
  count: number;
  dropped: number;
  rows: Record<string, unknown>[];
  quarantined: { row: Record<string, unknown>; issues: { field: string; message: string }[]; rowNumber?: number }[];
  chars: number;
}

interface AskResult {
  question: string;
  answer: string;
  sources: { kind: string; id: string; fileId: number; similarity: string }[];
  model: string;
}

type Tab = 'all' | 'queued' | 'processing' | 'done' | 'failed' | 'search' | 'pipeline' | 'monitor';

const API = '/api';
const ACCEPTED_EXTENSIONS = '.csv,.tsv,.xlsx,.xls,.ods,.json,.pdf,.docx,.pptx,.png,.jpg,.jpeg,.webp,.bmp,.tif,.tiff,.gif,.txt';

const TABS: { key: Tab; label: string }[] = [
  { key: 'all', label: 'All' },
  { key: 'queued', label: 'Queued' },
  { key: 'processing', label: 'Processing' },
  { key: 'done', label: 'Completed' },
  { key: 'failed', label: 'Failed' },
  { key: 'search', label: 'DB Search' },
  { key: 'pipeline', label: 'Pipeline' },
  { key: 'monitor', label: 'Monitor' },
];

const STATUS_MAP: Record<string, 'success' | 'warning' | 'danger' | 'info' | 'default'> = {
  normalized: 'success',
  parsed: 'info',
  failed: 'danger',
  queued: 'warning',
  processing: 'info',
  pending: 'default',
};

const FILE_ICONS: Record<string, React.ReactNode> = {
  csv: <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2"><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><polyline points="14 2 14 8 20 8"/><line x1="16" y1="13" x2="8" y2="13"/><line x1="16" y1="17" x2="8" y2="17"/><polyline points="10 9 9 9 8 9"/></svg>,
  xlsx: <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2"><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><polyline points="14 2 14 8 20 8"/><line x1="16" y1="13" x2="8" y2="13"/><line x1="16" y1="17" x2="8" y2="17"/></svg>,
  json: <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2"><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><polyline points="14 2 14 8 20 8"/><polyline points="16 13 12 13 12 17 16 17 16 13"/></svg>,
  pdf: <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2"><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><polyline points="14 2 14 8 20 8"/><line x1="16" y1="13" x2="8" y2="13"/><line x1="16" y1="17" x2="8" y2="17"/><polyline points="10 9 9 9 8 9"/></svg>,
  docx: <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2"><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><polyline points="14 2 14 8 20 8"/><line x1="16" y1="13" x2="8" y2="13"/><line x1="16" y1="17" x2="8" y2="17"/></svg>,
  default: <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2"><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><polyline points="14 2 14 8 20 8"/></svg>,
};

function getFileIcon(filename: string) {
  const ext = filename.split('.').pop()?.toLowerCase() ?? '';
  return FILE_ICONS[ext] ?? FILE_ICONS.default;
}

function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return '0 B';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

function formatCellValue(value: unknown): string {
  if (value === null || value === undefined) return '';
  if (typeof value === 'object') return JSON.stringify(value);
  return String(value);
}

function formatRelativeTime(dateString: string): string {
  const date = new Date(dateString);
  const now = new Date();
  const diffMs = now.getTime() - date.getTime();
  const diffMins = Math.floor(diffMs / 60000);
  const diffHours = Math.floor(diffMs / 3600000);
  const diffDays = Math.floor(diffMs / 86400000);

  if (diffMins < 1) return 'just now';
  if (diffMins < 60) return `${diffMins}m ago`;
  if (diffHours < 24) return `${diffHours}h ago`;
  return `${diffDays}d ago`;
}

function UploadSection({ upload, previewInputRef, previewFile, inputRef, dragging, setDragging, busy, notice, refresh }: {
  upload: (files: FileList | null) => void;
  previewInputRef: React.RefObject<HTMLInputElement>;
  previewFile: (file: File | undefined) => void;
  inputRef: React.RefObject<HTMLInputElement>;
  dragging: boolean;
  setDragging: (d: boolean) => void;
  busy: boolean;
  notice: string;
  refresh: () => void;
}) {
  return (
    <section className="app-section">
      <div className="section-header">
        <h2 className="section-title">Upload Files</h2>
        <div className="section-actions">
          <button
            type="button"
            className="btn-liquid btn-liquid-ghost"
            onClick={() => previewInputRef.current?.click()}
          >
            <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
              <path d="M1 12s4-8 11-8 11 8 11 8-4 8-11 8-11-8-11-8z"/>
              <circle cx="12" cy="12" r="3"/>
            </svg>
            Preview
          </button>
          <input
            ref={previewInputRef}
            type="file"
            accept={ACCEPTED_EXTENSIONS}
            style={{ display: 'none' }}
            onChange={(e) => previewFile(e.target.files?.[0])}
          />
          <button type="button" className="btn-liquid btn-liquid-secondary" onClick={() => void refresh()}>
            <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
              <polyline points="23 4 23 10 17 10"/>
              <path d="M20.49 15a9 9 0 1 1-2.12-9.36L23 10"/>
            </svg>
            Refresh
          </button>
        </div>
      </div>

      <div
        className={`dropzone-liquid ${dragging ? 'dragging' : ''}`}
        onDragOver={(e) => { e.preventDefault(); if (!busy) setDragging(true); }}
        onDragLeave={() => setDragging(false)}
        onDrop={(e) => {
          e.preventDefault();
          setDragging(false);
          if (busy) return;
          void upload(e.dataTransfer.files);
        }}
        onClick={() => { if (!busy) inputRef.current?.click(); }}
      >
        <div className="dropzone-liquid-content">
          <div style={{ marginBottom: '1rem', opacity: 0.5 }}>
            <svg width="48" height="48" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5">
              <path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/>
              <polyline points="17 8 12 3 7 8"/>
              <line x1="12" y1="3" x2="12" y2="15"/>
            </svg>
          </div>
          <strong style={{ fontSize: '1.125rem', display: 'block', marginBottom: '0.5rem' }}>
            {busy ? 'Uploading…' : 'Drop files here or click to select'}
          </strong>
          <small style={{ color: 'var(--text-muted)' }}>
            CSV, TSV, Excel, ODS, JSON, PDF, DOCX, PPTX, images, text — up to 100 MB per file
          </small>
          <input
            ref={inputRef}
            type="file"
            multiple
            accept={ACCEPTED_EXTENSIONS}
            style={{ display: 'none' }}
            onClick={(e) => e.stopPropagation()}
            onChange={(e) => upload(e.target.files)}
            disabled={busy}
          />
        </div>
      </div>

      {notice && (
        <div
          className="toast-liquid error"
          style={{ position: 'static', bottom: 'auto', right: 'auto', marginTop: '1rem' }}
        >
          {notice}
        </div>
      )}
    </section>
  );
}

function TabsNav({ tab, setTab }: { tab: Tab; setTab: (t: Tab) => void }) {
  return (
    <nav className="tabs-liquid" style={{ width: '100%' }}>
      {TABS.map((t) => (
        <button
          key={t.key}
          type="button"
          className={`tab-liquid ${tab === t.key ? 'active' : ''}`}
          onClick={() => setTab(t.key)}
        >
          {t.label}
        </button>
      ))}
    </nav>
  );
}

function UploadsList({ filtered, uploads, openRows }: {
  filtered: UploadRow[];
  uploads: UploadRow[];
  openRows: (row: UploadRow) => void;
}) {
  if (filtered.length === 0) {
    return (
      <section className="app-section">
        <div className="glass-card" style={{ padding: '3rem', textAlign: 'center' }}>
          <div className="empty-liquid">
            <div className="empty-liquid-icon">
              <svg width="32" height="32" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5">
                <path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/>
                <polyline points="17 8 12 3 7 8"/>
                <line x1="12" y1="3" x2="12" y2="15"/>
              </svg>
            </div>
            <p style={{ fontSize: '1rem', color: 'var(--text-secondary)' }}>
              {uploads.length === 0
                ? 'No files uploaded yet. Drop a file above to get started.'
                : 'No uploads match this filter.'}
            </p>
          </div>
        </div>
      </section>
    );
  }

  return (
    <section className="app-section">
      <div className="section-header">
        <h2 className="section-title">Uploads</h2>
        <span className="badge-liquid default">{uploads.length} total</span>
      </div>
      <div style={{ display: 'flex', flexDirection: 'column', gap: '0.75rem' }}>
        {filtered.map((u, index) => {
          const recordCount = Number(u.record_count) || 0;
          const quarantinedCount = Number(u.quarantined_count ?? 0) || 0;
          const sizeBytes = Number(u.size_bytes);
          const hasInspectableRows =
            (u.status === 'normalized' || u.status === 'parsed') &&
            (recordCount > 0 || quarantinedCount > 0);

          return (
            <div
              key={u.id}
              className="file-item-liquid"
              style={{ animationDelay: `${Math.min(index, 10) * 0.04}s` }}
            >
              <div className="file-item-icon">{getFileIcon(u.filename)}</div>
              <div className="file-item-info">
                <div className="file-item-name" title={u.filename}>{u.filename}</div>
                <div className="file-item-meta">
                  <span>{formatRelativeTime(u.created_at)}</span>
                  {Number.isFinite(sizeBytes) && (
                    <Fragment>
                      <span>•</span>
                      <span>{formatBytes(sizeBytes)}</span>
                    </Fragment>
                  )}
                  {recordCount > 0 && (
                    <Fragment>
                      <span>•</span>
                      <span>{recordCount} {recordCount === 1 ? 'row' : 'rows'}</span>
                    </Fragment>
                  )}
                  {quarantinedCount > 0 && (
                    <Fragment>
                      <span>•</span>
                      <span style={{ color: 'var(--warning)' }}>{quarantinedCount} quarantined</span>
                    </Fragment>
                  )}
                  {u.error && <span style={{ color: 'var(--danger)' }}>{u.error}</span>}
                </div>
              </div>
              <div className="file-item-actions">
                <span className={`badge-liquid ${STATUS_MAP[u.status] || 'default'}`}>
                  {u.status}
                </span>
                {hasInspectableRows && (
                  <button
                    type="button"
                    className="btn-liquid btn-liquid-ghost"
                    style={{ padding: '0.5rem 0.875rem', fontSize: '0.8125rem' }}
                    onClick={() => openRows(u)}
                  >
                    View rows
                  </button>
                )}
              </div>
            </div>
          );
        })}
      </div>
    </section>
  );
}

function AskFiles({ askQuestion, setAskQuestion, asking, hasUploads, ask, askResult }: {
  askQuestion: string;
  setAskQuestion: (q: string) => void;
  asking: boolean;
  hasUploads: boolean;
  ask: (e: FormEvent) => void;
  askResult: AskResult | null;
}) {
  return (
    <section className="app-section">
      <div className="section-header">
        <h2 className="section-title">Ask Your Files</h2>
        {!hasUploads && (
          <span className="badge-liquid warning">Upload files first</span>
        )}
      </div>
      <form onSubmit={ask} className="search-form" style={{ marginBottom: '1.5rem' }}>
        <input
          type="search"
          className="input-liquid"
          value={askQuestion}
          onChange={(e) => setAskQuestion(e.target.value)}
          placeholder="e.g. What is the total amount for Acme Corp?"
          aria-label="Ask question"
          style={{ flex: 1, minWidth: '200px' }}
        />
        <button
          type="submit"
          className="btn-liquid"
          disabled={asking || !hasUploads}
          style={{ padding: '0.875rem 1.5rem' }}
        >
          {asking ? (
            <>
              <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" style={{ animation: 'spin 1s linear infinite' }}>
                <circle cx="12" cy="12" r="10" strokeOpacity="0.25"/>
                <path d="M12 2a10 10 0 0 1 10 10" strokeLinecap="round"/>
              </svg>
              Thinking…
            </>
          ) : (
            <>
              <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
                <path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z"/>
              </svg>
              Ask
            </>
          )}
        </button>
      </form>
      {!hasUploads && (
        <p style={{ color: 'var(--text-muted)', textAlign: 'center', padding: '1rem' }}>
          Upload at least one file to enable questions.
        </p>
      )}
      {askResult && (
        <div className="answer-card">
          <div className="answer-question">Q: {askResult.question}</div>
          <div className="answer-text">{askResult.answer}</div>
          {askResult.sources.length > 0 && (
            <div className="answer-sources">
              <div style={{ fontSize: '0.75rem', fontWeight: 600, color: 'var(--text-muted)', marginBottom: '0.5rem' }}>
                Sources ({askResult.sources.length})
              </div>
              {askResult.sources.map((s, i) => (
                <div key={i} className="answer-source">
                  <span className="answer-source-badge">{s.kind} #{s.id}</span>
                  <span>File {s.fileId}</span>
                  <span>Similarity: {s.similarity}</span>
                </div>
              ))}
            </div>
          )}
          <div style={{ marginTop: '0.75rem', fontSize: '0.75rem', color: 'var(--text-muted)' }}>
            Model: {askResult.model}
          </div>
        </div>
      )}
    </section>
  );
}

function DialogModal({ dialog, setDialog }: {
  dialog: {
    title: string;
    headers: string[];
    rows: Record<string, unknown>[];
    quarantined: StoredRow[];
    documentText?: string | null;
    loading: boolean;
  } | null;
  setDialog: (d: typeof dialog) => void;
}) {
  if (!dialog) return null;

  return (
    <div className="modal-overlay" onClick={() => setDialog(null)}>
      <div className="modal-liquid" onClick={(e) => e.stopPropagation()}>
        <div className="modal-header">
          <h3 className="modal-title">{dialog.title}</h3>
          <button type="button" className="modal-close" onClick={() => setDialog(null)} aria-label="Close modal">
            <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
              <line x1="18" y1="6" x2="6" y2="18"/>
              <line x1="6" y1="6" x2="18" y2="18"/>
            </svg>
          </button>
        </div>
        <div className="modal-body">
          {dialog.loading ? (
            <div style={{ textAlign: 'center', padding: '2rem', color: 'var(--text-muted)' }}>
              <svg width="32" height="32" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" style={{ animation: 'spin 1s linear infinite', margin: '0 auto 1rem', opacity: 0.5 }}>
                <circle cx="12" cy="12" r="10" strokeOpacity="0.25"/>
                <path d="M12 2a10 10 0 0 1 10 10" strokeLinecap="round"/>
              </svg>
              Loading…
            </div>
          ) : (
            <Fragment>
              {dialog.documentText && (
                <div style={{ marginBottom: dialog.rows.length > 0 || dialog.quarantined.length > 0 ? '1.25rem' : 0 }}>
                  <div style={{ fontWeight: 600, marginBottom: '0.5rem', color: 'var(--text-primary)' }}>
                    Document Content ({dialog.documentText.length.toLocaleString()} chars)
                  </div>
                  <pre className="pe-code" style={{ maxHeight: '45vh' }}>{dialog.documentText}</pre>
                </div>
              )}
              {dialog.headers.length > 0 && dialog.rows.length > 0 && (
                <div style={{ overflow: 'auto', borderRadius: '10px', border: '1px solid rgba(255,255,255,0.2)' }}>
                  <table className="table-liquid">
                    <thead>
                      <tr>
                        {dialog.headers.map((h) => <th key={h}>{h}</th>)}
                      </tr>
                    </thead>
                    <tbody>
                      {dialog.rows.map((row, i) => (
                        <tr key={i}>
                          {dialog.headers.map((h) => (
                            <td key={h}>{formatCellValue(row[h])}</td>
                          ))}
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
              {dialog.quarantined.length > 0 && (
                <div style={{ marginTop: dialog.rows.length > 0 ? '1.5rem' : 0 }}>
                  <div style={{ fontWeight: 600, marginBottom: '0.75rem', color: 'var(--text-primary)' }}>
                    Quarantined Rows ({dialog.quarantined.length})
                  </div>
                  {dialog.quarantined.map((q, i) => (
                    <div key={i} style={{
                      padding: '0.75rem',
                      background: 'rgba(245, 158, 11, 0.1)',
                      border: '1px solid rgba(245, 158, 11, 0.2)',
                      borderRadius: '10px',
                      marginBottom: '0.5rem',
                    }}>
                      <code style={{ fontSize: '0.75rem', display: 'block', marginBottom: '0.5rem' }}>
                        Row #{q.row_number}: {JSON.stringify(q.data)}
                      </code>
                      {q.reasons && q.reasons.length > 0 && (
                        <div style={{ display: 'flex', flexWrap: 'wrap', gap: '0.5rem' }}>
                          {q.reasons.map((r, j) => (
                            <span key={j} style={{
                              fontSize: '0.75rem',
                              padding: '0.25rem 0.5rem',
                              background: 'rgba(239, 68, 68, 0.1)',
                              border: '1px solid rgba(239, 68, 68, 0.2)',
                              borderRadius: '999px',
                              color: '#b91c1c',
                            }}>
                              {r.field}: {r.message}
                            </span>
                          ))}
                        </div>
                      )}
                    </div>
                  ))}
                </div>
              )}
              {dialog.rows.length === 0 && dialog.quarantined.length === 0 && !dialog.documentText && (
                <div style={{ textAlign: 'center', padding: '2rem', color: 'var(--text-muted)' }}>
                  No rows available for this file.
                </div>
              )}
            </Fragment>
          )}
        </div>
      </div>
    </div>
  );
}

export default function App() {
  const [uploads, setUploads] = useState<UploadRow[]>([]);
  const [focusFile, setFocusFile] = useState<{ id: number; nonce: number } | null>(null);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState('');
  const [dragging, setDragging] = useState(false);
  const [tab, setTab] = useState<Tab>('all');
  const inputRef = useRef<HTMLInputElement>(null);
  const previewInputRef = useRef<HTMLInputElement>(null);

  const [dialog, setDialog] = useState<{
    title: string;
    headers: string[];
    rows: Record<string, unknown>[];
    quarantined: StoredRow[];
    documentText?: string | null;
    loading: boolean;
  } | null>(null);

  const [askQuestion, setAskQuestion] = useState('');
  const [asking, setAsking] = useState(false);
  const [askResult, setAskResult] = useState<AskResult | null>(null);

  const busyJobs = uploads.some((u) => u.status === 'queued' || u.status === 'processing');

  async function refresh() {
    try {
      const res = await fetch(`${API}/records`);
      if (!res.ok) return;
      const data: unknown = await res.json();
      if (Array.isArray(data)) {
        setUploads(data as UploadRow[]);
      }
    } catch {
      // keep existing state on transient network failure
    }
  }

  useEffect(() => {
    void refresh();
  }, []);

  useEffect(() => {
    if (!busyJobs) return;
    const timer = window.setInterval(() => void refresh(), 2500);
    return () => window.clearInterval(timer);
  }, [busyJobs]);

  const filtered = useMemo(() => {
    if (tab === 'all') return uploads;
    if (tab === 'done') return uploads.filter((u) => u.status === 'normalized' || u.status === 'parsed');
    return uploads.filter((u) => u.status === tab);
  }, [uploads, tab]);

  const hasUploads = uploads.length > 0;

  async function upload(files: FileList | null) {
    if (!files?.length || busy) return;
    setBusy(true);
    setNotice('');
    const problems: string[] = [];
    let newestId: number | null = null;
    for (const file of Array.from(files)) {
      const body = new FormData();
      body.append('file', file);
      try {
        const res = await fetch(`${API}/upload`, { method: 'POST', body });
        if (!res.ok) {
          problems.push(`${file.name}: ${(await res.text()).slice(0, 120)}`);
        } else {
          const created = (await res.json().catch(() => null)) as { fileId?: number } | null;
          if (created?.fileId) newestId = Number(created.fileId);
        }
      } catch (err) {
        problems.push(`${file.name}: ${String(err)}`);
      }
    }
    if (newestId !== null) setFocusFile({ id: newestId, nonce: Date.now() });
    setNotice(problems.join(' | '));
    setBusy(false);
    if (inputRef.current) inputRef.current.value = '';
    await refresh();
  }

  async function previewFile(file: File | undefined) {
    if (!file) return;
    setDialog({ title: `Preview: ${file.name}`, headers: [], rows: [], quarantined: [], loading: true });
    const body = new FormData();
    body.append('file', file);
    try {
      const res = await fetch(`${API}/preview`, { method: 'POST', body });
      if (!res.ok) throw new Error((await res.text()).slice(0, 200));
      const data = (await res.json()) as PreviewResponse;
      setDialog({
        title: `Preview: ${file.name} (${data.detected}, ${data.kind})`,
        headers: data.headers,
        rows: data.rows,
        quarantined: data.quarantined.map((q, i) => ({
          kind: 'quarantined',
          row_number: q.rowNumber ?? i + 1,
          data: q.row,
          reasons: q.issues,
        })),
        loading: false,
      });
    } catch (err) {
      setDialog({
        title: `Preview failed: ${String(err)}`,
        headers: [],
        rows: [],
        quarantined: [],
        loading: false,
      });
    }
    if (previewInputRef.current) previewInputRef.current.value = '';
  }

  function openFileInPipeline(fileId: number) {
    setFocusFile({ id: fileId, nonce: Date.now() });
    setTab('pipeline');
    window.scrollTo({ top: 0, behavior: 'smooth' });
  }

  async function openStoredFilePreview(fileId: number, filename: string) {
    setDialog({ title: `Preview: #${fileId} ${filename}`, headers: [], rows: [], quarantined: [], documentText: null, loading: true });
    try {
      const res = await fetch(`${API}/admin/pipeline/file/${fileId}`);
      if (!res.ok) throw new Error((await res.text()).slice(0, 200));
      const data = (await res.json()) as {
        records?: Array<{ rowNumber: number; data: Record<string, unknown> }>;
        quarantined?: Array<{ rowNumber: number; data: Record<string, unknown>; reasons: Array<{ field: string; message: string }> }>;
        document?: { content: string } | null;
      };
      const validRows = (data.records ?? []).map((r) => r.data);
      const quarantinedRows: StoredRow[] = (data.quarantined ?? []).map((q) => ({
        kind: 'quarantined',
        row_number: q.rowNumber,
        data: q.data,
        reasons: q.reasons,
      }));
      const headers = Array.from(new Set(validRows.flatMap((r) => Object.keys(r))));
      setDialog({
        title: `Preview: #${fileId} ${filename}`,
        headers,
        rows: validRows,
        quarantined: quarantinedRows,
        documentText: data.document?.content ?? null,
        loading: false,
      });
    } catch (err) {
      setDialog({
        title: `Could not load file preview: ${String(err)}`,
        headers: [],
        rows: [],
        quarantined: [],
        documentText: null,
        loading: false,
      });
    }
  }

  async function openRows(row: UploadRow) {
    setDialog({ title: `Rows: ${row.filename}`, headers: [], rows: [], quarantined: [], loading: true });
    try {
      const res = await fetch(`${API}/records/${row.id}/rows`);
      if (!res.ok) throw new Error((await res.text()).slice(0, 200));
      const data = (await res.json()) as { rows?: StoredRow[] };
      const allRows = Array.isArray(data.rows) ? data.rows : [];
      const validRows = allRows.filter((r) => r.kind === 'record').map((r) => r.data);
      const quarantinedRows = allRows.filter((r) => r.kind === 'quarantined');
      const headers = Array.from(new Set(validRows.flatMap((r) => Object.keys(r))));
      setDialog({
        title: `Rows: ${row.filename}`,
        headers,
        rows: validRows,
        quarantined: quarantinedRows,
        loading: false,
      });
    } catch (err) {
      setDialog({
        title: `Could not load rows: ${String(err)}`,
        headers: [],
        rows: [],
        quarantined: [],
        loading: false,
      });
    }
  }

  async function ask(e: FormEvent) {
    e.preventDefault();
    if (!askQuestion.trim()) return;
    setAsking(true);
    setAskResult(null);
    try {
      // Omit fileIds to search across all uploaded files without hitting any array cap.
      const res = await fetch(`${API}/ask`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ question: askQuestion, limit: 10 }),
      });
      if (!res.ok) throw new Error((await res.text()).slice(0, 200));
      setAskResult((await res.json()) as AskResult);
    } catch (err) {
      setAskResult({
        question: askQuestion,
        answer: `Error: ${String(err)}`,
        sources: [],
        model: 'unknown',
      });
    } finally {
      setAsking(false);
    }
  }

  return (
    <div className="app-container">
      <header className="app-header">
        <h1 className="app-title">File Parser &amp; Normalizer</h1>
        <p className="app-subtitle">
          Drop files to queue them for parsing, normalization and PostgreSQL persistence.
          Preview first, inspect rows, then search or ask questions across everything you uploaded.
        </p>
      </header>

      <main className="app-main">
        <UploadSection
          upload={upload}
          previewInputRef={previewInputRef}
          previewFile={previewFile}
          inputRef={inputRef}
          dragging={dragging}
          setDragging={setDragging}
          busy={busy}
          notice={notice}
          refresh={refresh}
        />

        <TabsNav tab={tab} setTab={setTab} />

        {tab === 'search' ? (
          <DatabaseSearchPanel
            refreshSignal={uploads.length}
            onOpenInPipeline={openFileInPipeline}
            onPreviewFile={openStoredFilePreview}
          />
        ) : tab === 'pipeline' ? (
          <PipelineExplorer uploads={uploads} focusFile={focusFile} />
        ) : tab === 'monitor' ? (
          <MonitorDashboard />
        ) : (
          <Fragment>
            <UploadsList filtered={filtered} uploads={uploads} openRows={openRows} />
            <DatabaseSearchPanel
              refreshSignal={uploads.length}
              onOpenInPipeline={openFileInPipeline}
              onPreviewFile={openStoredFilePreview}
            />
            <AskFiles
              askQuestion={askQuestion}
              setAskQuestion={setAskQuestion}
              asking={asking}
              hasUploads={hasUploads}
              ask={ask}
              askResult={askResult}
            />
          </Fragment>
        )}

        <DialogModal dialog={dialog} setDialog={setDialog} />
      </main>
    </div>
  );
}
