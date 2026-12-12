import { useEffect, useMemo, useRef, useState, type FormEvent } from 'react';
import MonitorDashboard from './MonitorDashboard';

interface UploadRow {
  id: string;
  filename: string;
  mime_type: string;
  status: string;
  error: string | null;
  created_at: string;
  record_count: string;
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
  quarantined: { row: Record<string, unknown>; issues: { field: string; message: string }[] }[];
  chars: number;
}

interface SearchResult {
  kind: 'record' | 'document';
  id: string;
  file_id: string;
  payload: Record<string, unknown>;
  similarity: number;
}

interface AskResult {
  question: string;
  answer: string;
  sources: { kind: string; id: string; fileId: number; similarity: string }[];
  model: string;
}

type Tab = 'all' | 'queued' | 'processing' | 'done' | 'failed' | 'monitor';

const API = '/api';
const TABS: { key: Tab; label: string }[] = [
  { key: 'all', label: 'All' },
  { key: 'queued', label: 'Queued' },
  { key: 'processing', label: 'Processing' },
  { key: 'done', label: 'Completed' },
  { key: 'failed', label: 'Failed' },
  { key: 'monitor', label: '🔍 Monitor' },
];

export default function App() {
  const [uploads, setUploads] = useState<UploadRow[]>([]);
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
    loading: boolean;
  } | null>(null);

  const [query, setQuery] = useState('');
  const [scope, setScope] = useState<'all' | 'records' | 'documents'>('all');
  const [matches, setMatches] = useState<SearchResult[] | null>(null);
  const [searching, setSearching] = useState(false);

  const [askQuestion, setAskQuestion] = useState('');
  const [asking, setAsking] = useState(false);
  const [askResult, setAskResult] = useState<AskResult | null>(null);

  const busyJobs = uploads.some((u) => u.status === 'queued' || u.status === 'processing');

  async function refresh() {
    try {
      const res = await fetch(`${API}/records`);
      setUploads((await res.json()) as UploadRow[]);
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

  const fileIds = useMemo(
    () => uploads.filter((u) => Number(u.id) > 0).map((u) => Number(u.id)),
    [uploads],
  );

  async function upload(files: FileList | null) {
    if (!files?.length) return;
    setBusy(true);
    setNotice('');
    const problems: string[] = [];
    for (const file of Array.from(files)) {
      const body = new FormData();
      body.append('file', file);
      try {
        const res = await fetch(`${API}/upload`, { method: 'POST', body });
        if (!res.ok) problems.push(`${file.name}: ${(await res.text()).slice(0, 120)}`);
      } catch (err) {
        problems.push(`${file.name}: ${String(err)}`);
      }
    }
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
          row_number: i + 1,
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

  async function openRows(row: UploadRow) {
    setDialog({ title: `Rows: ${row.filename}`, headers: [], rows: [], quarantined: [], loading: true });
    try {
      const res = await fetch(`${API}/records/${row.id}/rows`);
      const data = (await res.json()) as { rows: StoredRow[] };
      const headers = Array.from(new Set(data.rows.flatMap((r) => Object.keys(r.data))));
      setDialog({
        title: `Rows: ${row.filename}`,
        headers,
        rows: data.rows.filter((r) => r.kind === 'record').map((r) => r.data),
        quarantined: data.rows.filter((r) => r.kind === 'quarantined'),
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

  async function search(e: FormEvent) {
    e.preventDefault();
    if (!query.trim()) return;
    setSearching(true);
    try {
      const res = await fetch(`${API}/search`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ query, limit: 10, scope }),
      });
      const data = (await res.json()) as { results?: SearchResult[] };
      setMatches(data.results ?? []);
    } catch {
      setMatches([]);
    } finally {
      setSearching(false);
    }
  }

  async function ask(e: FormEvent) {
    e.preventDefault();
    if (!askQuestion.trim()) return;
    setAsking(true);
    setAskResult(null);
    try {
      const res = await fetch(`${API}/ask`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ question: askQuestion, fileIds, limit: 10 }),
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
    <div style={{ maxWidth: 860, margin: '2rem auto', fontFamily: 'sans-serif' }}>
      <h1>File Parser &amp; Normalizer</h1>
      <p>
        Drop files to queue them for parsing, normalization and PostgreSQL persistence. Preview a
        file first, inspect normalized rows, then search or ask questions across everything you
        uploaded.
      </p>

      <div
        className={`dropzone${dragging ? ' dragging' : ''}`}
        onDragOver={(e) => { e.preventDefault(); setDragging(true); }}
        onDragLeave={() => setDragging(false)}
        onDrop={(e) => {
          e.preventDefault();
          setDragging(false);
          void upload(e.dataTransfer.files);
        }}
        onClick={() => inputRef.current?.click()}
      >
        <strong>{busy ? 'Queueing…' : 'Drop files here or click to select'}</strong>
        <br />
        <small>CSV, Excel, JSON, PDF, DOCX, images, text — 25 MB per file</small>
        <input
          ref={inputRef}
          type="file"
          multiple
          accept=".csv,.tsv,.xlsx,.xls,.ods,.json,.pdf,.docx,.doc,.png,.jpg,.jpeg,.webp,.bmp,.tif,.tiff,.txt"
          style={{ display: 'none' }}
          onChange={(e) => upload(e.target.files)}
          disabled={busy}
        />
      </div>

      <div className="toolbar">
        <button type="button" onClick={() => previewInputRef.current?.click()}>
          Preview a file before upload
        </button>
        <input
          ref={previewInputRef}
          type="file"
          style={{ display: 'none' }}
          onChange={(e) => previewFile(e.target.files?.[0])}
        />
        <button type="button" onClick={() => void refresh()}>Refresh status</button>
      </div>

      {notice && <p className="error">{notice}</p>}

      <div className="tabs">
        {TABS.map((t) => (
          <button
            key={t.key}
            type="button"
            className={tab === t.key ? 'active' : ''}
            onClick={() => setTab(t.key)}
          >
            {t.label}
          </button>
        ))}
      </div>

      {tab === 'monitor' ? (
        <MonitorDashboard />
      ) : (
        <>
          <h2>Uploads</h2>
          <ul className="uploads">
            {filtered.map((u) => (
              <li key={u.id}>
                <span className={`badge ${u.status}`}>{u.status}</span>{' '}
                <strong>{u.filename}</strong>{' '}
                <small>{u.record_count} rows</small>
                {u.error && <span className="error"> — {u.error}</span>}
                {(u.status === 'normalized' || u.status === 'parsed') && Number(u.record_count) > 0 && (
                  <button type="button" className="link" onClick={() => openRows(u)}>view rows</button>
                )}
              </li>
            ))}
            {filtered.length === 0 && <li className="empty">Nothing in this view yet.</li>}
          </ul>

          <h2>Semantic search</h2>
          <form onSubmit={search} className="search-form">
            <input
              type="search"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder="e.g. customer with a large invoice"
              aria-label="Search query"
            />
            <select value={scope} onChange={(e) => setScope(e.target.value as typeof scope)} aria-label="Scope">
              <option value="all">All</option>
              <option value="records">Records</option>
              <option value="documents">Documents</option>
            </select>
            <button type="submit" disabled={searching}>{searching ? 'Searching…' : 'Search'}</button>
          </form>
          {matches && (
            <ul className="matches">
              {matches.map((m, i) => (
                <li key={`${m.kind}-${m.id}-${i}`}>
                  <strong>{m.kind}</strong> · file #{m.file_id} · similarity {Number(m.similarity).toFixed(3)}
                  <pre>{JSON.stringify(m.payload, null, 2)}</pre>
                </li>
              ))}
            </ul>
          )}

          <h2>Ask your files</h2>
          <form onSubmit={ask} className="search-form">
            <input
              type="search"
              value={askQuestion}
              onChange={(e) => setAskQuestion(e.target.value)}
              placeholder="e.g. What is the total amount for Acme Corp?"
              aria-label="Ask question"
            />
            <button type="submit" disabled={asking || fileIds.length === 0}>
              {asking ? 'Thinking…' : 'Ask'}
            </button>
          </form>
          {fileIds.length === 0 && <p className="hint">Upload at least one file to enable questions.</p>}
          {askResult && (
            <div className="answer">
              <p><strong>Q:</strong> {askResult.question}</p>
              <p><strong>A:</strong> {askResult.answer}</p>
              {askResult.sources.length > 0 && (
                <details>
                  <summary>Sources ({askResult.sources.length})</summary>
                  <ul>
                    {askResult.sources.map((s, i) => (
                      <li key={i}>{s.kind} #{s.id} (file {s.fileId}) — {s.similarity}</li>
                    ))}
                  </ul>
                </details>
              )}
              <small>Model: {askResult.model}</small>
            </div>
          )}

          {dialog && (
            <div className="modal-backdrop" onClick={() => setDialog(null)}>
              <div className="modal" onClick={(e) => e.stopPropagation()}>
                <div className="modal-head">
                  <h3>{dialog.title}</h3>
                  <button type="button" onClick={() => setDialog(null)}>Close</button>
                </div>
                {dialog.loading ? <p>Loading…</p> : (
                  <>
                    {dialog.headers.length > 0 && (
                      <div className="table-scroll">
                        <table>
                          <thead><tr>{dialog.headers.map((h) => <th key={h}>{h}</th>)}</tr></thead>
                          <tbody>
                            {dialog.rows.map((row, i) => (
                              <tr key={i}>
                                {dialog.headers.map((h) => <td key={h}>{String(row[h] ?? '')}</td>)}
                              </tr>
                            ))}
                          </tbody>
                        </table>
                      </div>
                    )}
                    {dialog.quarantined.length > 0 && (
                      <div className="quarantine">
                        <h4>Quarantined rows</h4>
                        {dialog.quarantined.map((q, i) => (
                          <div key={i}>
                            <code>{JSON.stringify(q.data)}</code>
                            <small>{q.reasons?.map((r) => `${r.field}: ${r.message}`).join(', ')}</small>
                          </div>
                        ))}
                      </div>
                    )}
                    {dialog.headers.length === 0 && dialog.quarantined.length === 0 && (
                      <p>No rows available for this file.</p>
                    )}
                  </>
                )}
              </div>
            </div>
          )}
        </>
      )}
    </div>
  );
}
