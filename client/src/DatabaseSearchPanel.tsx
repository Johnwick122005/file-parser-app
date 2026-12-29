import { useEffect, useMemo, useState, type FormEvent } from 'react';

interface DbFileOption {
  id: number;
  filename: string;
  mimeType: string;
  status: string;
  sizeBytes: number;
  recordCount: number;
  quarantinedCount: number;
  chunkCount: number;
}

interface DbFieldOption {
  name: string;
  count: number;
}

interface DbMetaResponse {
  files: DbFileOption[];
  fields: DbFieldOption[];
  counts: {
    uploadedFiles: number;
    normalizedRecords: number;
    documentTexts: number;
    documentChunks: number;
    quarantinedRows: number;
  };
}

interface DbSearchHit {
  kind: 'record' | 'document' | 'quarantined';
  id: string;
  fileId: number;
  filename: string;
  fileStatus: string;
  rowNumber?: number | null;
  pageNumber?: number | null;
  chunkIndex?: number | null;
  matchType: 'exact' | 'semantic' | 'hybrid';
  similarity?: number;
  payload: Record<string, unknown>;
  reasons?: Array<{ field: string; message: string }> | null;
}

interface DbSearchResponse {
  query: string;
  mode: string;
  scope: string;
  tookMs: number;
  count: number;
  warning?: string;
  results: DbSearchHit[];
}

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function HighlightText({ text, query }: { text: string; query: string }) {
  const q = query.trim();
  if (!q) return <>{text}</>;
  const tokens = Array.from(
    new Set(
      [q, ...q.split(/\s+/).filter((t) => t.length >= 2)].map(escapeRegExp),
    ),
  );
  if (tokens.length === 0) return <>{text}</>;
  const regex = new RegExp(`(${tokens.join('|')})`, 'gi');
  const parts = text.split(regex);
  return (
    <>
      {parts.map((part, idx) =>
        idx % 2 === 1 ? (
          <mark key={idx} className="dbs-mark">{part}</mark>
        ) : (
          <span key={idx}>{part}</span>
        ),
      )}
    </>
  );
}

function formatValue(value: unknown): string {
  if (value === null || value === undefined) return 'null';
  if (typeof value === 'object') return JSON.stringify(value);
  return String(value);
}

function MatchBadge({ hit }: { hit: DbSearchHit }) {
  if (hit.matchType === 'hybrid') {
    return (
      <span className="badge-liquid success">
        Exact + AI {hit.similarity !== undefined ? `(${(hit.similarity * 100).toFixed(0)}%)` : ''}
      </span>
    );
  }
  if (hit.matchType === 'exact') {
    return <span className="badge-liquid info">Exact Match</span>;
  }
  return (
    <span className="badge-liquid warning">
      Semantic {hit.similarity !== undefined ? `${(hit.similarity * 100).toFixed(0)}%` : ''}
    </span>
  );
}

export default function DatabaseSearchPanel({
  refreshSignal = 0,
  onOpenInPipeline,
  onPreviewFile,
}: {
  refreshSignal?: number;
  onOpenInPipeline?: (fileId: number) => void;
  onPreviewFile?: (fileId: number, filename: string) => void;
}) {
  const [meta, setMeta] = useState<DbMetaResponse | null>(null);
  const [query, setQuery] = useState('');
  const [mode, setMode] = useState<'hybrid' | 'keyword' | 'semantic'>('hybrid');
  const [scope, setScope] = useState<'all' | 'records' | 'documents' | 'quarantined'>('all');
  const [fileId, setFileId] = useState<string>('');
  const [field, setField] = useState<string>('');
  const [limit, setLimit] = useState<number>(25);

  const [viewMode, setViewMode] = useState<'cards' | 'table' | 'json'>('cards');
  const [expandedDocs, setExpandedDocs] = useState<Record<string, boolean>>({});
  const [searching, setSearching] = useState(false);
  const [error, setError] = useState('');
  const [response, setResponse] = useState<DbSearchResponse | null>(null);

  async function loadMeta() {
    try {
      const res = await fetch('/api/db-search/meta');
      if (!res.ok) return;
      setMeta((await res.json()) as DbMetaResponse);
    } catch {
      // keep existing metadata on transient failure
    }
  }

  useEffect(() => {
    void loadMeta();
  }, [refreshSignal]);

  async function runSearch(override?: {
    query?: string;
    mode?: 'hybrid' | 'keyword' | 'semantic';
    scope?: 'all' | 'records' | 'documents' | 'quarantined';
    fileId?: string;
    field?: string;
    limit?: number;
  }) {
    const q = override?.query ?? query;
    const m = override?.mode ?? mode;
    const s = override?.scope ?? scope;
    const fid = override?.fileId ?? fileId;
    const fld = override?.field ?? field;
    const lim = override?.limit ?? limit;

    if (m === 'semantic' && !q.trim()) {
      setError('Enter a search query for Semantic mode, or switch to Keyword/Hybrid to browse.');
      return;
    }

    setSearching(true);
    setError('');
    try {
      const body: Record<string, unknown> = {
        query: q,
        mode: m,
        scope: s,
        limit: lim,
      };
      if (fid) body.fileId = Number(fid);
      if (fld) body.field = fld;

      const res = await fetch('/api/db-search', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });
      if (!res.ok) {
        throw new Error((await res.text()).slice(0, 220));
      }
      const data = (await res.json()) as DbSearchResponse;
      setResponse(data);
      setExpandedDocs({});
    } catch (err) {
      setError(`Database search failed: ${String(err)}`);
    } finally {
      setSearching(false);
    }
  }

  function handleSubmit(e: FormEvent) {
    e.preventDefault();
    void runSearch();
  }

  function handleReset() {
    setQuery('');
    setMode('hybrid');
    setScope('all');
    setFileId('');
    setField('');
    setResponse(null);
    setError('');
  }

  function handleExportResults() {
    if (!response) return;
    const blob = new Blob([JSON.stringify(response, null, 2)], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `db-search-results-${Date.now()}.json`;
    a.click();
    URL.revokeObjectURL(url);
  }

  const recordHits = useMemo(
    () => (response?.results ?? []).filter((r) => r.kind === 'record' || r.kind === 'quarantined'),
    [response],
  );
  const documentHits = useMemo(
    () => (response?.results ?? []).filter((r) => r.kind === 'document'),
    [response],
  );
  const tableColumns = useMemo(
    () => Array.from(new Set(recordHits.flatMap((h) => Object.keys(h.payload)))),
    [recordHits],
  );

  return (
    <section className="app-section dbs-root">
      <div className="section-header" style={{ marginBottom: '1rem' }}>
        <div>
          <h2 className="section-title" style={{ margin: 0 }}>Database Search &amp; Explorer</h2>
          <p className="dbs-subtitle">
            Dig directly into PostgreSQL across normalized records, full document chunks, and quarantined rows using exact SQL, AI semantic search, or both.
          </p>
        </div>
        {meta && (
          <div className="dbs-stats-strip">
            <span className="badge-liquid default">{meta.counts.uploadedFiles} files</span>
            <span className="badge-liquid success">{meta.counts.normalizedRecords} records</span>
            <span className="badge-liquid info">
              {meta.counts.documentTexts} docs ({meta.counts.documentChunks} chunks)
            </span>
            {meta.counts.quarantinedRows > 0 && (
              <span className="badge-liquid warning">{meta.counts.quarantinedRows} quarantined</span>
            )}
          </div>
        )}
      </div>

      {/* Main Search Card */}
      <div className="dbs-panel">
        <form onSubmit={handleSubmit} className="dbs-form">
          <div className="dbs-search-row">
            <input
              type="search"
              className="input-liquid"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder="Search names, emails, amounts, IDs, concepts, PDF/DOCX passages… (leave blank to browse)"
              aria-label="Database search query"
              style={{ flex: 1, minWidth: '240px', background: 'rgba(255,255,255,0.85)' }}
            />
            <button type="submit" className="btn-liquid" disabled={searching} style={{ padding: '0.85rem 1.5rem' }}>
              {searching ? 'Digging…' : query.trim() ? 'Search DB' : 'Browse DB'}
            </button>
            <button type="button" className="btn-liquid btn-liquid-secondary" onClick={handleReset}>
              Clear
            </button>
          </div>

          {/* Mode & Scope Pills */}
          <div className="dbs-controls-row">
            <div className="dbs-control-group">
              <span className="dbs-label">Mode</span>
              <div className="pe-toggle-row" style={{ marginBottom: 0 }}>
                {([
                  { key: 'hybrid', label: 'Hybrid (Exact + AI)' },
                  { key: 'keyword', label: 'Keyword (SQL)' },
                  { key: 'semantic', label: 'Semantic (AI)' },
                ] as const).map((m) => (
                  <button
                    key={m.key}
                    type="button"
                    className={`pe-pill ${mode === m.key ? 'active' : ''}`}
                    onClick={() => setMode(m.key)}
                  >
                    {m.label}
                  </button>
                ))}
              </div>
            </div>

            <div className="dbs-control-group">
              <span className="dbs-label">Table</span>
              <div className="pe-toggle-row" style={{ marginBottom: 0 }}>
                {([
                  { key: 'all', label: 'All' },
                  { key: 'records', label: 'Records' },
                  { key: 'documents', label: 'Documents' },
                  { key: 'quarantined', label: 'Quarantined' },
                ] as const).map((s) => (
                  <button
                    key={s.key}
                    type="button"
                    className={`pe-pill ${scope === s.key ? 'active' : ''}`}
                    onClick={() => setScope(s.key)}
                  >
                    {s.label}
                  </button>
                ))}
              </div>
            </div>
          </div>

          {/* File, Column & Limit Filters */}
          <div className="dbs-filters-row">
            <label className="dbs-filter">
              <span className="dbs-label">Filter by File</span>
              <select
                className="input-liquid select-liquid dbs-select"
                value={fileId}
                onChange={(e) => setFileId(e.target.value)}
              >
                <option value="">All Uploaded Files ({meta?.files.length ?? 0})</option>
                {(meta?.files ?? []).map((f) => (
                  <option key={f.id} value={String(f.id)}>
                    #{f.id} {f.filename} ({f.recordCount > 0 ? `${f.recordCount} rows` : `${f.chunkCount || 1} doc`})
                  </option>
                ))}
              </select>
            </label>

            <label className="dbs-filter">
              <span className="dbs-label">Filter by Column (Records)</span>
              <select
                className="input-liquid select-liquid dbs-select"
                value={field}
                onChange={(e) => {
                  setField(e.target.value);
                  if (e.target.value && scope === 'documents') setScope('records');
                }}
              >
                <option value="">Any Column</option>
                {(meta?.fields ?? []).map((f) => (
                  <option key={f.name} value={f.name}>
                    {f.name} ({f.count})
                  </option>
                ))}
              </select>
            </label>

            <label className="dbs-filter" style={{ maxWidth: '130px' }}>
              <span className="dbs-label">Max Results</span>
              <select
                className="input-liquid select-liquid dbs-select"
                value={limit}
                onChange={(e) => setLimit(Number(e.target.value))}
              >
                <option value={25}>25</option>
                <option value={50}>50</option>
                <option value={100}>100</option>
              </select>
            </label>
          </div>
        </form>

        {error && (
          <div className="toast-liquid error" style={{ position: 'static', bottom: 'auto', right: 'auto', marginTop: '1rem' }}>
            {error}
          </div>
        )}

        {response?.warning && (
          <div className="toast-liquid warning" style={{ position: 'static', bottom: 'auto', right: 'auto', marginTop: '1rem' }}>
            {response.warning}
          </div>
        )}

        {/* Results Section */}
        {response && (
          <div className="dbs-results-wrap">
            <div className="dbs-results-bar">
              <div className="dbs-results-meta">
                <strong>{response.count} {response.count === 1 ? 'result' : 'results'}</strong>
                <span className="dbs-muted">in {response.tookMs}ms</span>
                {recordHits.length > 0 && <span className="badge-liquid default">{recordHits.length} row(s)</span>}
                {documentHits.length > 0 && <span className="badge-liquid info">{documentHits.length} doc chunk(s)</span>}
              </div>
              <div className="dbs-results-actions">
                <div className="pe-toggle-row" style={{ marginBottom: 0 }}>
                  {(['cards', 'table', 'json'] as const).map((v) => (
                    <button
                      key={v}
                      type="button"
                      className={`pe-pill ${viewMode === v ? 'active' : ''}`}
                      onClick={() => setViewMode(v)}
                    >
                      {v === 'cards' ? 'Readable Cards' : v === 'table' ? 'Table View' : 'JSON'}
                    </button>
                  ))}
                </div>
                <button type="button" className="pe-pill" onClick={handleExportResults}>
                  Export JSON
                </button>
              </div>
            </div>

            {response.results.length === 0 ? (
              <div className="pe-placeholder" style={{ padding: '2rem' }}>
                No matching data found in PostgreSQL for your current query and filters.
              </div>
            ) : viewMode === 'json' ? (
              <pre className="pe-code" style={{ maxHeight: 520 }}>
                {JSON.stringify(response.results, null, 2)}
              </pre>
            ) : viewMode === 'table' ? (
              <div className="dbs-table-views">
                {recordHits.length > 0 && (
                  <div style={{ marginBottom: documentHits.length > 0 ? '1.25rem' : 0 }}>
                    <div className="pe-table-caption">Matched Records ({recordHits.length})</div>
                    <div className="pe-table-wrap" style={{ maxHeight: 460, overflow: 'auto' }}>
                      <table className="pe-table">
                        <thead>
                          <tr>
                            <th>File</th>
                            <th>Row</th>
                            <th>Match</th>
                            <th>Open</th>
                            {tableColumns.map((col) => <th key={col}>{col}</th>)}
                          </tr>
                        </thead>
                        <tbody>
                          {recordHits.map((hit) => (
                            <tr key={`${hit.kind}-${hit.id}`} style={hit.kind === 'quarantined' ? { background: '#fffbeb' } : undefined}>
                              <td title={hit.filename} style={{ whiteSpace: 'nowrap', fontWeight: 600 }}>
                                #{hit.fileId} {hit.filename.slice(0, 28)}{hit.filename.length > 28 ? '…' : ''}
                              </td>
                              <td>{hit.rowNumber ?? '—'}</td>
                              <td><MatchBadge hit={hit} /></td>
                              <td style={{ whiteSpace: 'nowrap' }}>
                                <div style={{ display: 'inline-flex', gap: '0.3rem' }}>
                                  {onOpenInPipeline && (
                                    <button
                                      type="button"
                                      className="pe-pill active"
                                      onClick={() => onOpenInPipeline(hit.fileId)}
                                    >
                                      Pipeline
                                    </button>
                                  )}
                                  {onPreviewFile && (
                                    <button
                                      type="button"
                                      className="pe-pill"
                                      onClick={() => onPreviewFile(hit.fileId, hit.filename)}
                                    >
                                      Preview
                                    </button>
                                  )}
                                </div>
                              </td>
                              {tableColumns.map((col) => (
                                <td key={col}>
                                  {hit.payload[col] === null || hit.payload[col] === undefined ? (
                                    <span className="pe-null">null</span>
                                  ) : (
                                    <HighlightText text={formatValue(hit.payload[col])} query={response.query} />
                                  )}
                                </td>
                              ))}
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </div>
                  </div>
                )}

                {documentHits.length > 0 && (
                  <div>
                    <div className="pe-table-caption">Matched Document Passages ({documentHits.length})</div>
                    <div className="pe-table-wrap" style={{ maxHeight: 460, overflow: 'auto' }}>
                      <table className="pe-table">
                        <thead>
                          <tr>
                            <th>File</th>
                            <th>Location</th>
                            <th>Match</th>
                            <th>Open</th>
                            <th>Matched Content</th>
                          </tr>
                        </thead>
                        <tbody>
                          {documentHits.map((hit) => (
                            <tr key={`${hit.kind}-${hit.id}`}>
                              <td style={{ whiteSpace: 'nowrap', fontWeight: 600 }}>
                                #{hit.fileId} {hit.filename}
                              </td>
                              <td style={{ whiteSpace: 'nowrap' }}>
                                {hit.pageNumber ? `Page ${hit.pageNumber}` : ''}
                                {hit.chunkIndex !== undefined && hit.chunkIndex !== null ? ` • Chunk #${hit.chunkIndex + 1}` : ''}
                              </td>
                              <td><MatchBadge hit={hit} /></td>
                              <td style={{ whiteSpace: 'nowrap' }}>
                                <div style={{ display: 'inline-flex', gap: '0.3rem' }}>
                                  {onOpenInPipeline && (
                                    <button
                                      type="button"
                                      className="pe-pill active"
                                      onClick={() => onOpenInPipeline(hit.fileId)}
                                    >
                                      Pipeline
                                    </button>
                                  )}
                                  {onPreviewFile && (
                                    <button
                                      type="button"
                                      className="pe-pill"
                                      onClick={() => onPreviewFile(hit.fileId, hit.filename)}
                                    >
                                      Preview
                                    </button>
                                  )}
                                </div>
                              </td>
                              <td>
                                <HighlightText
                                  text={String(hit.payload.snippet ?? hit.payload.content ?? '')}
                                  query={response.query}
                                />
                              </td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </div>
                  </div>
                )}
              </div>
            ) : (
              /* READABLE CARDS VIEW */
              <div className="dbs-cards-list">
                {response.results.map((hit) => {
                  const key = `${hit.kind}-${hit.id}`;
                  const isDocExpanded = Boolean(expandedDocs[key]);
                  const fullDocText = String(hit.payload.content ?? '');
                  const snippetDocText = String(hit.payload.snippet ?? fullDocText);
                  const canExpand = hit.kind === 'document' && fullDocText.length > snippetDocText.length;

                  return (
                    <div
                      key={key}
                      className={`dbs-hit-card ${hit.kind === 'quarantined' ? 'quarantined' : ''}`}
                    >
                      <div className="dbs-hit-head">
                        <span className={`result-kind ${hit.kind === 'document' ? 'document' : 'record'}`}>
                          {hit.kind}
                        </span>
                        <span className="dbs-hit-file" title={hit.filename}>
                          #{hit.fileId} {hit.filename}
                        </span>
                        {hit.rowNumber !== undefined && hit.rowNumber !== null && (
                          <span className="dbs-hit-loc">Row #{hit.rowNumber}</span>
                        )}
                        {hit.pageNumber !== undefined && hit.pageNumber !== null && (
                          <span className="dbs-hit-loc">Page {hit.pageNumber}</span>
                        )}
                        {hit.chunkIndex !== undefined && hit.chunkIndex !== null && (
                          <span className="dbs-hit-loc">Chunk #{hit.chunkIndex + 1}</span>
                        )}
                        <div style={{ marginLeft: 'auto', display: 'flex', alignItems: 'center', gap: '0.45rem', flexWrap: 'wrap' }}>
                          <MatchBadge hit={hit} />
                          {onOpenInPipeline && (
                            <button
                              type="button"
                              className="pe-pill active"
                              onClick={() => onOpenInPipeline(hit.fileId)}
                            >
                              Open in Pipeline
                            </button>
                          )}
                          {onPreviewFile && (
                            <button
                              type="button"
                              className="pe-pill"
                              onClick={() => onPreviewFile(hit.fileId, hit.filename)}
                            >
                              Preview
                            </button>
                          )}
                        </div>
                      </div>

                      {hit.kind === 'document' ? (
                        <div className="dbs-doc-body">
                          <div className="pe-doc-text">
                            <HighlightText
                              text={isDocExpanded ? fullDocText : snippetDocText}
                              query={response.query}
                            />
                          </div>
                          {canExpand && (
                            <button
                              type="button"
                              className="pe-pill"
                              style={{ marginTop: '0.6rem' }}
                              onClick={() =>
                                setExpandedDocs((prev) => ({ ...prev, [key]: !prev[key] }))
                              }
                            >
                              {isDocExpanded
                                ? 'Show excerpt'
                                : `Show full content (${fullDocText.length.toLocaleString()} chars)`}
                            </button>
                          )}
                        </div>
                      ) : (
                        <div className="dbs-rec-body">
                          <div className="pe-kv-grid">
                            {Object.entries(hit.payload).map(([k, v]) => (
                              <div key={k} className="pe-kv-item">
                                <div className="pe-kv-key">{k}</div>
                                <div className="pe-kv-val">
                                  {v === null || v === undefined ? (
                                    <span className="pe-null">null</span>
                                  ) : (
                                    <HighlightText text={formatValue(v)} query={response.query} />
                                  )}
                                </div>
                              </div>
                            ))}
                          </div>
                          {hit.reasons && hit.reasons.length > 0 && (
                            <div className="pe-quarantine-reasons" style={{ marginTop: '0.65rem', marginBottom: 0 }}>
                              {hit.reasons.map((r, ri) => (
                                <span key={ri} className="pe-reason-chip">
                                  {r.field}: {r.message}
                                </span>
                              ))}
                            </div>
                          )}
                        </div>
                      )}
                    </div>
                  );
                })}
              </div>
            )}
          </div>
        )}
      </div>
    </section>
  );
}
