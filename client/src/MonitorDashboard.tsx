import { useEffect, useRef, useState, type FormEvent, Fragment } from 'react';

/* ────────────────── Types ────────────────── */
interface QueueJob {
  id: string;
  name: string;
  data: { fileId: number; filename: string; mime: string };
  progress: number;
  timestamp: number;
  processedOn?: number;
  finishedOn?: number;
  failedReason?: string;
  returnvalue?: unknown;
}

interface QueueStats {
  waiting: number;
  active: number;
  completed: number;
  failed: number;
  delayed: number;
  paused: number;
}

interface WorkerInfo {
  id: string;
  isRunning: boolean;
  concurrency: number;
  processed: number;
  failed: number;
}

interface PipelineStage {
  key: string;
  label: string;
  icon: string;
  status: 'pending' | 'running' | 'done' | 'failed' | 'skipped';
  duration?: number;
  details?: string;
}

interface FileTimelineEvent {
  fileId: number;
  filename: string;
  timestamp: string;
  stage: string;
  status: 'started' | 'completed' | 'failed';
  details?: string;
}

interface DbStats {
  uploadedFiles: number;
  normalizedRecords: number;
  documentTexts: number;
  quarantinedRows: number;
  recordEmbeddings: number;
  totalSizeBytes: number;
}

interface HealthResponse {
  ok: boolean;
  database: string;
  embedding: { model: string; dimension: number };
  ollama: { reachable: boolean; chatModel: string; embedModel: string; models: string[]; error?: string };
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

/* ────────────────── Utility ────────────────── */
const API = '/api';
const ADMIN_API = '/admin'; // We'll add this to the server

function fmtTime(ms: number): string {
  if (ms < 1000) return `${ms}ms`;
  if (ms < 60000) return `${(ms / 1000).toFixed(1)}s`;
  return `${Math.floor(ms / 60000)}m ${Math.floor((ms % 60000) / 1000)}s`;
}

function fmtBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes}B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)}KB`;
  return `${(bytes / 1024 / 1024).toFixed(1)}MB`;
}

function timeAgo(ts: number): string {
  const diff = Date.now() - ts;
  if (diff < 60000) return `${Math.floor(diff / 1000)}s ago`;
  if (diff < 3600000) return `${Math.floor(diff / 60000)}m ago`;
  return `${Math.floor(diff / 3600000)}h ago`;
}

/* ────────────────── Components ────────────────── */

function StatCard({ label, value, sub, color = '#3b82f6' }: {
  label: string; value: string | number; sub?: string; color?: string
}) {
  return (
    <div style={styles.statCard}><div style={{...styles.statLabel, color}}>{label}</div>
      <div style={styles.statValue}>{value}</div>
      {sub && <div style={styles.statSub}>{sub}</div>}
    </div>
  );
}

function StageBadge({ stage }: { stage: PipelineStage }) {
  const colors: Record<PipelineStage['status'], string> = {
    pending: '#9ca3af', running: '#3b82f6', done: '#22c55e', failed: '#ef4444', skipped: '#f59e0b'
  };
  const dots: Record<PipelineStage['status'], string> = {
    pending: '⏳', running: '⚙️', done: '✅', failed: '❌', skipped: '⏭️'
  };
  return (
    <div style={{...styles.stageBadge, borderLeftColor: colors[stage.status]}} title={stage.details}>
      <span style={{fontSize: 16}}>{dots[stage.status]}</span>
      <div>
        <div style={styles.stageLabel}>{stage.label}</div>
        {stage.duration && <div style={styles.stageDuration}>{fmtTime(stage.duration)}</div>}
      </div>
    </div>
  );
}

function LogLine({ line, level = 'info' }: { line: string; level?: 'info' | 'warn' | 'error' | 'debug' }) {
  const colors = { info: '#e5e7eb', warn: '#fbbf24', error: '#f87171', debug: '#9ca3af' };
  return <div style={{...styles.logLine, color: colors[level]}}>{line}</div>;
}

function EmptyState({ icon, text }: { icon: string; text: string }) {
  return (
    <div style={styles.emptyState}>
      <div style={styles.emptyIcon}>{icon}</div>
      <div style={styles.emptyText}>{text}</div>
    </div>
  );
}

/* ────────────────── Main Dashboard ────────────────── */
export default function MonitorDashboard() {
  /* ─── State ─── */
  const [activeTab, setActiveTab] = useState<'overview' | 'queue' | 'pipeline' | 'database' | 'logs' | 'test'>('overview');
  const [autoRefresh, setAutoRefresh] = useState(true);
  const [refreshInterval, setRefreshInterval] = useState(3000);

  // Data
  const [health, setHealth] = useState<HealthResponse | null>(null);
  const [queueStats, setQueueStats] = useState<QueueStats | null>(null);
  const [queueJobs, setQueueJobs] = useState<QueueJob[]>([]);
  const [workers, setWorkers] = useState<WorkerInfo[]>([]);
  const [dbStats, setDbStats] = useState<DbStats | null>(null);
  const [pipelineStages, setPipelineStages] = useState<PipelineStage[]>([]);
  const [fileTimeline, setFileTimeline] = useState<FileTimelineEvent[]>([]);
  const [logs, setLogs] = useState<string[]>([]);
  const [searchQuery, setSearchQuery] = useState('');
  const [searchResults, setSearchResults] = useState<SearchResult[] | null>(null);
  const [askQuestion, setAskQuestion] = useState('');
  const [askResult, setAskResult] = useState<AskResult | null>(null);
  const [loading, setLoading] = useState({ health: false, queue: false, db: false, pipeline: false, logs: false });
  const logRef = useRef<HTMLDivElement>(null);

  /* ─── Fetch helpers ─── */
  async function fetchJson<T>(url: string, init?: RequestInit): Promise<T | null> {
    try {
      const res = await fetch(url, { ...init, headers: { 'Content-Type': 'application/json', ...init?.headers } });
      if (!res.ok) throw new Error(`${res.status} ${await res.text()}`);
      return res.json();
    } catch (e) {
      return null;
    }
  }

  /* ─── Data loading ─── */
  async function loadHealth() {
    setLoading(l => ({...l, health: true}));
    const data = await fetchJson<HealthResponse>(`${API}/health`);
    setHealth(data);
    setLoading(l => ({...l, health: false}));
  }

  async function loadQueue() {
    setLoading(l => ({...l, queue: true}));
    const [stats, jobs, workerList] = await Promise.all([
      fetchJson<QueueStats>(`${ADMIN_API}/queue/stats`),
      fetchJson<QueueJob[]>(`${ADMIN_API}/queue/jobs?limit=50`),
      fetchJson<WorkerInfo[]>(`${ADMIN_API}/workers`),
    ]);
    if (stats) setQueueStats(stats);
    if (jobs) setQueueJobs(jobs);
    if (workerList) setWorkers(workerList);
    setLoading(l => ({...l, queue: false}));
  }

  async function loadDb() {
    setLoading(l => ({...l, db: true}));
    const data = await fetchJson<DbStats>(`${ADMIN_API}/db/stats`);
    if (data) setDbStats(data);
    setLoading(l => ({...l, db: false}));
  }

  async function loadPipeline() {
    setLoading(l => ({...l, pipeline: true}));
    const [stages, timeline] = await Promise.all([
      fetchJson<PipelineStage[]>(`${ADMIN_API}/pipeline/stages`),
      fetchJson<FileTimelineEvent[]>(`${ADMIN_API}/pipeline/timeline?limit=100`),
    ]);
    if (stages) setPipelineStages(stages);
    if (timeline) setFileTimeline(timeline);
    setLoading(l => ({...l, pipeline: false}));
  }

  async function loadLogs() {
    setLoading(l => ({...l, logs: true}));
    const data = await fetchJson<string[]>(`${ADMIN_API}/logs?lines=200`);
    if (data) setLogs(data);
    setLoading(l => ({...l, logs: false}));
  }

  async function loadAll() {
    await Promise.all([loadHealth(), loadQueue(), loadDb(), loadPipeline(), loadLogs()]);
  }

  /* ─── Auto-refresh ─── */
  useEffect(() => {
    loadAll();
    if (!autoRefresh) return;
    const id = window.setInterval(loadAll, refreshInterval);
    return () => window.clearInterval(id);
  }, [autoRefresh, refreshInterval]);

  /* ─── Actions ─── */
  async function handleSearch(e: FormEvent) {
    e.preventDefault();
    if (!searchQuery.trim()) return;
    const data = await fetchJson<{ results: SearchResult[] }>(`${API}/search`, {
      method: 'POST', body: JSON.stringify({ query: searchQuery, limit: 10, scope: 'all' })
    });
    setSearchResults(data?.results ?? []);
  }

  async function handleAsk(e: FormEvent) {
    e.preventDefault();
    if (!askQuestion.trim()) return;
    const fileIds = queueJobs.map(j => j.data.fileId).filter((v,i,a) => a.indexOf(v)===i);
    const data = await fetchJson<AskResult>(`${API}/ask`, {
      method: 'POST', body: JSON.stringify({ question: askQuestion, fileIds, limit: 10 })
    });
    if (data) setAskResult(data);
  }

  async function retryJob(jobId: string) {
    await fetch(`${ADMIN_API}/queue/jobs/${jobId}/retry`, { method: 'POST' });
    loadQueue();
  }

  async function clearCompleted() {
    await fetch(`${ADMIN_API}/queue/clean/completed`, { method: 'POST' });
    loadQueue();
  }

  async function clearFailed() {
    await fetch(`${ADMIN_API}/queue/clean/failed`, { method: 'POST' });
    loadQueue();
  }

  /* ─── Render sections ─── */
  const tabs: { key: 'overview' | 'queue' | 'pipeline' | 'database' | 'logs' | 'test'; label: string }[] = [
    { key: 'overview', label: '📊 Overview' },
    { key: 'queue', label: '📋 Queue' },
    { key: 'pipeline', label: '⚙️ Pipeline' },
    { key: 'database', label: '🗄️ Database' },
    { key: 'logs', label: '📝 Logs' },
    { key: 'test', label: '🧪 Test API' },
  ];

  return (
    <div style={styles.container}>
      {/* Header */}
      <header style={styles.header}>
        <div style={styles.titleRow}>
          <h1 style={styles.title}>🔍 File Parser Monitor</h1>
          <div style={styles.statusPill}>
            {health?.ok ? '🟢 Healthy' : '🔴 Degraded'}
          </div>
        </div>
        <div style={styles.controls}>
          <label style={styles.toggle}>
            <input type="checkbox" checked={autoRefresh} onChange={e => setAutoRefresh(e.target.checked)} />
            Auto-refresh
          </label>
          <select value={refreshInterval} onChange={e => setRefreshInterval(Number(e.target.value))} style={styles.select}>
            <option value={1000}>1s</option>
            <option value={3000}>3s</option>
            <option value={5000}>5s</option>
            <option value={10000}>10s</option>
          </select>
          <button onClick={loadAll} disabled={Object.values(loading).some(v => v)} style={styles.btnPrimary}>
            {Object.values(loading).some(v => v) ? '⏳ Loading…' : '🔄 Refresh Now'}
          </button>
        </div>
      </header>

      {/* Tabs */}
      <nav style={styles.tabs}>
        {tabs.map(t => (
          <button key={t.key} style={{...styles.tab, ...(activeTab === t.key ? styles.tabActive : {})}}
            onClick={() => setActiveTab(t.key as typeof activeTab)}>{t.label}</button>
        ))}
      </nav>

      {/* Content */}
      <main style={styles.main}>

        {/* ───── OVERVIEW ───── */}
        {activeTab === 'overview' && (
          <div style={styles.grid}>
            <StatCard label="Queue Waiting" value={queueStats?.waiting ?? '—'} color="#3b82f6" />
            <StatCard label="Queue Active" value={queueStats?.active ?? '—'} color="#f59e0b" />
            <StatCard label="Completed" value={queueStats?.completed ?? '—'} color="#22c55e" />
            <StatCard label="Failed" value={queueStats?.failed ?? '—'} color="#ef4444" />
            <StatCard label="Uploaded Files" value={dbStats?.uploadedFiles ?? '—'} color="#8b5cf6" />
            <StatCard label="Normalized Rows" value={dbStats?.normalizedRecords ?? '—'} color="#06b6d4" />
            <StatCard label="Quarantined" value={dbStats?.quarantinedRows ?? '—'} color="#f97316" />
            <StatCard label="Total Size" value={dbStats ? fmtBytes(dbStats.totalSizeBytes) : '—'} color="#ec4899" />
          </div>
        )}

        {/* ───── QUEUE ───── */}
        {activeTab === 'queue' && (
          <div style={styles.section}>
            <div style={styles.sectionHead}>
              <h2 style={styles.sectionTitle}>BullMQ Queue</h2>
              <div style={styles.queueActions}>
                <button onClick={clearCompleted} style={styles.btnGhost}>🗑️ Clear Completed</button>
                <button onClick={clearFailed} style={styles.btnGhost}>🗑️ Clear Failed</button>
              </div>
            </div>

            {queueStats && (
              <div style={styles.queueStats}>
                <StatCard label="Waiting" value={queueStats.waiting} color="#3b82f6" />
                <StatCard label="Active" value={queueStats.active} color="#f59e0b" />
                <StatCard label="Completed" value={queueStats.completed} color="#22c55e" />
                <StatCard label="Failed" value={queueStats.failed} color="#ef4444" />
                <StatCard label="Delayed" value={queueStats.delayed} color="#8b5cf6" />
                <StatCard label="Paused" value={queueStats.paused} color="#9ca3af" />
              </div>
            )}

            <div style={styles.tableWrap}>
              <table style={styles.table}>
                <thead><tr>
                  <th>Job ID</th><th>File</th><th>Status</th><th>Progress</th>
                  <th>Created</th><th>Duration</th><th>Actions</th>
                </tr></thead>
                <tbody>
                  {queueJobs.length === 0 ? (
                    <tr><td colSpan={7} style={styles.emptyCell}>No jobs in queue</td></tr>
                  ) : queueJobs.map(job => (
                    <tr key={job.id} style={job.failedReason ? styles.failedRow : {}}>
                      <td style={styles.jobId}>{job.id.slice(0,8)}…</td>
                      <td style={styles.filename}>{job.data.filename} <span style={styles.mime}>({job.data.mime})</span></td>
                      <td>
                        <span style={{
                          ...styles.badge,
                          background: job.failedReason ? '#fee2e2' :
                            job.finishedOn ? '#dcfce7' : job.processedOn ? '#dbeafe' : '#fef3c7',
                          color: job.failedReason ? '#991b1b' :
                            job.finishedOn ? '#166534' : job.processedOn ? '#1e40af' : '#92400e'
                        }}>
                          {job.failedReason ? 'Failed' : job.finishedOn ? 'Done' : job.processedOn ? 'Running' : 'Waiting'}
                        </span>
                      </td>
                      <td>
                        <div style={styles.progressBar}>
                          <div style={{...styles.progressFill, width: `${job.progress}%`}} />
                        </div>
                        <span style={styles.progressText}>{job.progress}%</span>
                      </td>
                      <td style={styles.timestamp}>{timeAgo(job.timestamp)}</td>
                      <td>
                        {job.processedOn && job.finishedOn && fmtTime(job.finishedOn - job.processedOn)}
                        {job.processedOn && !job.finishedOn && '…'}
                      </td>
                      <td>
                        {job.failedReason && (
                          <button onClick={() => retryJob(job.id)} style={styles.btnSmall}>🔁 Retry</button>
                        )}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>

            {workers.length > 0 && (
              <div style={styles.workerSection}>
                <h3 style={styles.subTitle}>Workers</h3>
                <div style={styles.workerGrid}>
                  {workers.map(w => (
                    <div key={w.id} style={styles.workerCard}>
                      <div style={styles.workerHead}>
                        <span style={styles.workerId}>{w.id.slice(-8)}</span>
                        <span style={{...styles.badge, background: w.isRunning ? '#dcfce7' : '#fee2e2', color: w.isRunning ? '#166534' : '#991b1b'}}>
                          {w.isRunning ? 'Running' : 'Stopped'}
                        </span>
                      </div>
                      <div style={styles.workerStats}>
                        <div><span style={styles.label}>Concurrency:</span> {w.concurrency}</div>
                        <div><span style={styles.label}>Processed:</span> {w.processed}</div>
                        <div><span style={styles.label}>Failed:</span> {w.failed}</div>
                      </div>
                    </div>
                  ))}
                </div>
              </div>
            )}
          </div>
        )}

        {/* ───── PIPELINE ───── */}
        {activeTab === 'pipeline' && (
          <div style={styles.section}>
            <h2 style={styles.sectionTitle}>Processing Pipeline</h2>
            <p style={styles.helpText}>Shows the current/last file's pipeline stages with timings</p>

            {pipelineStages.length > 0 && (
              <div style={styles.pipelineFlow}>
                {pipelineStages.map((s, i) => (
                  <Fragment key={s.key}>
                    <StageBadge stage={s} />
                    {i < pipelineStages.length - 1 && <div style={styles.arrow}>→</div>}
                  </Fragment>
                ))}
              </div>
            )}

            <h3 style={styles.subTitle}>Recent File Timeline</h3>
            <div style={styles.timeline}>
              {fileTimeline.length === 0 ? (
                <EmptyState icon="📭" text="No pipeline events recorded yet" />
              ) : fileTimeline.map((evt, i) => (
                <div key={i} style={styles.timelineItem}>
                  <div style={styles.timelineDot} />
                  <div style={styles.timelineContent}>
                    <div style={styles.timelineHead}>
                      <strong>{evt.filename}</strong>
                      <span style={{...styles.badge, background: evt.status === 'failed' ? '#fee2e2' : evt.status === 'completed' ? '#dcfce7' : '#dbeafe', color: evt.status === 'failed' ? '#991b1b' : evt.status === 'completed' ? '#166534' : '#1e40af'}}>
                        {evt.status}
                      </span>
                      <span style={styles.timestamp}>{evt.timestamp}</span>
                    </div>
                    <div style={styles.timelineStage}>{evt.stage}</div>
                    {evt.details && <div style={styles.timelineDetails}>{evt.details}</div>}
                  </div>
                </div>
              ))}
            </div>
          </div>
        )}

        {/* ───── DATABASE ───── */}
        {activeTab === 'database' && (
          <div style={styles.section}>
            <h2 style={styles.sectionTitle}>Database Statistics</h2>
            {dbStats && (
              <div style={styles.dbGrid}>
                <StatCard label="Uploaded Files" value={dbStats.uploadedFiles} />
                <StatCard label="Normalized Records" value={dbStats.normalizedRecords} />
                <StatCard label="Document Texts" value={dbStats.documentTexts} />
                <StatCard label="Quarantined Rows" value={dbStats.quarantinedRows} />
                <StatCard label="Record Embeddings" value={dbStats.recordEmbeddings} />
                <StatCard label="Total Upload Size" value={fmtBytes(dbStats.totalSizeBytes)} />
              </div>
            )}
            <h3 style={styles.subTitle}>Table Schema</h3>
            <pre style={styles.schemaCode}>
{`CREATE TABLE uploaded_files (
  id BIGSERIAL PRIMARY KEY,
  filename TEXT NOT NULL,
  mime_type TEXT NOT NULL,
  size_bytes BIGINT NOT NULL,
  status TEXT DEFAULT 'pending',
  error TEXT,
  created_at TIMESTAMPTZ DEFAULT now()
);

CREATE TABLE normalized_records (
  id BIGSERIAL PRIMARY KEY,
  file_id BIGINT REFERENCES uploaded_files(id) ON DELETE CASCADE,
  row_number INT,
  data JSONB NOT NULL,
  embedding vector(768),
  created_at TIMESTAMPTZ DEFAULT now()
);

CREATE TABLE document_text (
  file_id BIGINT PRIMARY KEY REFERENCES uploaded_files(id) ON DELETE CASCADE,
  content TEXT NOT NULL,
  page_count INT,
  embedding vector(768),
  created_at TIMESTAMPTZ DEFAULT now()
);

CREATE TABLE quarantined_records (
  id BIGSERIAL PRIMARY KEY,
  file_id BIGINT REFERENCES uploaded_files(id) ON DELETE CASCADE,
  row_number INT,
  data JSONB NOT NULL,
  reasons JSONB NOT NULL,
  created_at TIMESTAMPTZ DEFAULT now()
);

CREATE TABLE record_embeddings (
  id BIGSERIAL PRIMARY KEY,
  file_id BIGINT REFERENCES uploaded_files(id) ON DELETE CASCADE,
  row_number INT,
  embedding vector(768) NOT NULL,
  created_at TIMESTAMPTZ DEFAULT now()
);

-- HNSW cosine indexes on all embedding columns`}
            </pre>
          </div>
        )}

        {/* ───── LOGS ───── */}
        {activeTab === 'logs' && (
          <div style={styles.section}>
            <div style={styles.sectionHead}>
              <h2 style={styles.sectionTitle}>Live Logs (last 200 lines)</h2>
              <button onClick={loadLogs} style={styles.btnGhost}>🔄 Refresh</button>
            </div>
            <div ref={logRef} style={styles.logContainer}>
              {logs.length === 0 ? (
                <EmptyState icon="📭" text="No logs available" />
              ) : logs.map((line, i) => {
                const level = line.includes('ERROR') || line.includes('error') ? 'error'
                  : line.includes('WARN') || line.includes('warn') ? 'warn'
                  : line.includes('DEBUG') || line.includes('debug') ? 'debug'
                  : 'info';
                return <LogLine key={i} line={line} level={level} />;
              })}
            </div>
          </div>
        )}

        {/* ───── TEST API ───── */}
        {activeTab === 'test' && (
          <div style={styles.section}>
            <h2 style={styles.sectionTitle}>Test API Endpoints</h2>

            <div style={styles.testCard}>
              <h3>🔍 Semantic Search</h3>
              <form onSubmit={handleSearch} style={styles.form}>
                <input
                  type="search" value={searchQuery} onChange={e => setSearchQuery(e.target.value)}
                  placeholder="e.g. customer with large invoice" style={styles.input} required />
                <button type="submit" style={styles.btnPrimary}>Search</button>
              </form>
              {searchResults && (
                <div style={styles.results}>
                  <h4>{searchResults.length} results</h4>
                  {searchResults.map((r, i) => (
                    <div key={i} style={styles.resultItem}>
                      <div style={styles.resultHead}>
                        <span style={{...styles.badge, background: r.kind === 'record' ? '#dbeafe' : '#fef3c7', color: r.kind === 'record' ? '#1e40af' : '#92400e'}}>
                          {r.kind}
                        </span>
                        <span>File #{r.file_id}</span>
                        <span style={styles.similarity}>Similarity: {Number(r.similarity).toFixed(3)}</span>
                      </div>
                      <pre style={styles.resultJson}>{JSON.stringify(r.payload, null, 2)}</pre>
                    </div>
                  ))}
                </div>
              )}
            </div>

            <div style={styles.testCard}>
              <h3>❓ Ask Your Files (RAG)</h3>
              <form onSubmit={handleAsk} style={styles.form}>
                <input
                  type="search" value={askQuestion} onChange={e => setAskQuestion(e.target.value)}
                  placeholder="e.g. What is the total amount for Acme Corp?" style={styles.input} required />
                <button type="submit" disabled={askQuestion.trim() === ''} style={styles.btnPrimary}>Ask</button>
              </form>
              {askResult && (
                <div style={styles.askResult}>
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
            </div>

            <div style={styles.testCard}>
              <h3>🩺 Health Check</h3>
              <pre style={styles.json}>{JSON.stringify(health, null, 2)}</pre>
            </div>
          </div>
        )}

      </main>
    </div>
  );
}

/* ────────────────── Styles ────────────────── */
const styles: Record<string, React.CSSProperties> = {
  container: { fontFamily: 'system-ui, sans-serif', maxWidth: 1400, margin: '0 auto', padding: '1.5rem' },
  header: { display: 'flex', justifyContent: 'space-between', alignItems: 'flex-end', marginBottom: '1.5rem', flexWrap: 'wrap', gap: '1rem' },
  titleRow: { display: 'flex', alignItems: 'center', gap: '1rem' },
  title: { margin: 0, fontSize: '1.75rem' },
  statusPill: { padding: '0.25rem 0.75rem', borderRadius: 999, fontSize: '0.875rem', fontWeight: 600, background: '#f3f4f6' },
  controls: { display: 'flex', alignItems: 'center', gap: '0.75rem', flexWrap: 'wrap' },
  toggle: { display: 'flex', alignItems: 'center', gap: '0.375rem', fontSize: '0.875rem', cursor: 'pointer' },
  select: { padding: '0.375rem 0.75rem', borderRadius: 6, border: '1px solid #d1d5db', fontSize: '0.875rem' },
  btnPrimary: { padding: '0.5rem 1rem', borderRadius: 6, border: 'none', background: '#3b82f6', color: 'white', fontWeight: 500, cursor: 'pointer' },
  btnGhost: { padding: '0.5rem 1rem', borderRadius: 6, border: '1px solid #d1d5db', background: 'white', cursor: 'pointer' },
  btnSmall: { padding: '0.25rem 0.5rem', borderRadius: 4, border: '1px solid #3b82f6', background: 'white', color: '#3b82f6', fontSize: '0.75rem', cursor: 'pointer' },
  tabs: { display: 'flex', gap: '0.25rem', borderBottom: '1px solid #e5e7eb', paddingBottom: '0.25rem', marginBottom: '1.5rem', flexWrap: 'wrap' },
  tab: { padding: '0.5rem 1rem', borderRadius: 6, border: 'none', background: 'transparent', cursor: 'pointer', fontSize: '0.875rem', color: '#6b7280' },
  tabActive: { background: '#3b82f6', color: 'white' },
  main: { minHeight: 500 },
  grid: { display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(180px, 1fr))', gap: '1rem', marginBottom: '1.5rem' },
  statCard: { background: 'white', border: '1px solid #e5e7eb', borderRadius: 8, padding: '1rem', boxShadow: '0 1px 2px rgba(0,0,0,0.05)' },
  statLabel: { fontSize: '0.75rem', fontWeight: 600, textTransform: 'uppercase', letterSpacing: '0.05em', marginBottom: '0.25rem' },
  statValue: { fontSize: '1.5rem', fontWeight: 700 },
  statSub: { fontSize: '0.75rem', color: '#9ca3af', marginTop: '0.25rem' },
  section: { background: 'white', border: '1px solid #e5e7eb', borderRadius: 8, padding: '1.5rem' },
  sectionHead: { display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '1rem', flexWrap: 'wrap', gap: '0.5rem' },
  sectionTitle: { margin: 0, fontSize: '1.125rem' },
  queueActions: { display: 'flex', gap: '0.5rem' },
  queueStats: { display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(120px, 1fr))', gap: '0.75rem', marginBottom: '1rem' },
  tableWrap: { overflowX: 'auto' },
  table: { width: '100%', borderCollapse: 'collapse', fontSize: '0.8125rem' },
  emptyCell: { textAlign: 'center', padding: '2rem', color: '#9ca3af' },
  failedRow: { background: '#fef2f2' },
  jobId: { fontFamily: 'monospace', fontSize: '0.75rem', color: '#6b7280' },
  filename: { fontWeight: 500 },
  mime: { fontSize: '0.75rem', color: '#9ca3af', marginLeft: '0.5rem' },
  badge: { display: 'inline-block', padding: '0.125rem 0.5rem', borderRadius: 999, fontSize: '0.75rem', fontWeight: 600 },
  progressBar: { width: '100px', height: 6, background: '#e5e7eb', borderRadius: 3, overflow: 'hidden', display: 'inline-block' },
  progressFill: { height: '100%', background: '#3b82f6', transition: 'width 0.3s' },
  progressText: { fontSize: '0.75rem', color: '#6b7280', marginLeft: '0.5rem' },
  timestamp: { fontSize: '0.75rem', color: '#9ca3af', whiteSpace: 'nowrap' },
  workerSection: { marginTop: '1.5rem', paddingTop: '1.5rem', borderTop: '1px solid #e5e7eb' },
  subTitle: { margin: '0 0 1rem', fontSize: '1rem' },
  workerGrid: { display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(200px, 1fr))', gap: '1rem' },
  workerCard: { background: '#f9fafb', border: '1px solid #e5e7eb', borderRadius: 8, padding: '1rem' },
  workerHead: { display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '0.75rem' },
  workerId: { fontFamily: 'monospace', fontSize: '0.8125rem', color: '#6b7280' },
  workerStats: { display: 'flex', flexDirection: 'column', gap: '0.25rem', fontSize: '0.8125rem' },
  label: { color: '#6b7280', marginRight: '0.5rem' },
  pipelineFlow: { display: 'flex', alignItems: 'flex-start', gap: '0.5rem', flexWrap: 'wrap', marginBottom: '2rem', padding: '1rem', background: '#f9fafb', borderRadius: 8 },
  arrow: { fontSize: '1.5rem', color: '#9ca3af', alignSelf: 'center' },
  stageBadge: { display: 'flex', alignItems: 'center', gap: '0.5rem', padding: '0.5rem 0.75rem', background: 'white', border: '1px solid #e5e7eb', borderLeftWidth: 4, borderRadius: 6, minWidth: 140 },
  stageLabel: { fontWeight: 500, fontSize: '0.8125rem' },
  stageDuration: { fontSize: '0.75rem', color: '#9ca3af' },
  timeline: { display: 'flex', flexDirection: 'column', gap: '1rem' },
  timelineItem: { display: 'flex', gap: '1rem', position: 'relative' },
  timelineDot: { width: 12, height: 12, borderRadius: '50%', background: '#3b82f6', border: '3px solid white', boxShadow: '0 0 0 1px #d1d5db', flexShrink: 0, marginTop: '0.25rem' },
  timelineContent: { flex: 1 },
  timelineHead: { display: 'flex', alignItems: 'center', gap: '0.75rem', flexWrap: 'wrap', marginBottom: '0.25rem' },
  timelineStage: { fontWeight: 500, color: '#374151' },
  timelineDetails: { fontSize: '0.8125rem', color: '#6b7280', fontFamily: 'monospace' },
  emptyState: { textAlign: 'center', padding: '3rem', color: '#9ca3af' },
  emptyIcon: { fontSize: '3rem', marginBottom: '0.5rem' },
  emptyText: { fontSize: '0.875rem' },
  dbGrid: { display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(180px, 1fr))', gap: '1rem', marginBottom: '2rem' },
  schemaCode: { background: '#1e1e1e', color: '#d4d4d4', padding: '1rem', borderRadius: 6, overflow: 'auto', fontSize: '0.75rem', lineHeight: 1.5 },
  logContainer: { background: '#1e1e1e', color: '#d4d4d4', padding: '1rem', borderRadius: 6, fontFamily: 'monospace', fontSize: '0.75rem', lineHeight: 1.6, maxHeight: 500, overflow: 'auto' },
  logLine: { padding: '0.125rem 0', borderBottom: '1px solid #333' },
  testCard: { marginBottom: '1.5rem', padding: '1rem', background: '#f9fafb', border: '1px solid #e5e7eb', borderRadius: 8 },
  form: { display: 'flex', gap: '0.5rem', marginBottom: '1rem', flexWrap: 'wrap' },
  input: { flex: 1, minWidth: 200, padding: '0.5rem 0.75rem', border: '1px solid #d1d5db', borderRadius: 6, fontSize: '0.875rem' },
  results: { display: 'flex', flexDirection: 'column', gap: '0.75rem' },
  resultItem: { background: 'white', border: '1px solid #e5e7eb', borderRadius: 6, padding: '0.75rem' },
  resultHead: { display: 'flex', alignItems: 'center', gap: '0.5rem', marginBottom: '0.5rem', flexWrap: 'wrap' },
  similarity: { fontSize: '0.75rem', color: '#6b7280', marginLeft: 'auto' },
  resultJson: { margin: 0, fontSize: '0.75rem', maxHeight: 200, overflow: 'auto' },
  askResult: { background: 'white', border: '1px solid #e5e7eb', borderRadius: 6, padding: '1rem' },
  json: { background: '#1e1e1e', color: '#d4d4d4', padding: '1rem', borderRadius: 6, overflow: 'auto', fontSize: '0.75rem', maxHeight: 300 },
  helpText: { margin: '0 0 1rem', color: '#6b7280', fontSize: '0.875rem' },
};