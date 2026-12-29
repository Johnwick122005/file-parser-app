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
const ADMIN_API = '/api/admin';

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
  const diff = Math.max(0, Date.now() - ts);
  if (diff < 60000) return `${Math.floor(diff / 1000)}s ago`;
  if (diff < 3600000) return `${Math.floor(diff / 60000)}m ago`;
  return `${Math.floor(diff / 3600000)}h ago`;
}

function shortId(id: string): string {
  return id.length > 10 ? `${id.slice(0, 8)}…` : id;
}

/* ────────────────── Components ────────────────── */

function StatCard({ label, value, sub, color = '#3b82f6' }: {
  label: string; value: string | number; sub?: string; color?: string;
}) {
  return (
    <div style={styles.statCard}>
      <div style={{ ...styles.statLabel, color }}>{label}</div>
      <div style={styles.statValue}>{value}</div>
      {sub && <div style={styles.statSub}>{sub}</div>}
    </div>
  );
}

function StageBadge({ stage }: { stage: PipelineStage }) {
  const colors: Record<PipelineStage['status'], string> = {
    pending: '#9ca3af', running: '#3b82f6', done: '#22c55e', failed: '#ef4444', skipped: '#f59e0b',
  };
  const dots: Record<PipelineStage['status'], string> = {
    pending: '⏳', running: '⚙️', done: '✅', failed: '❌', skipped: '⏭️',
  };
  return (
    <div style={{ ...styles.stageBadge, borderLeftColor: colors[stage.status] }} title={stage.details}>
      <span style={{ fontSize: 16 }}>{dots[stage.status]}</span>
      <div>
        <div style={styles.stageLabel}>{stage.label}</div>
        {stage.duration !== undefined && <div style={styles.stageDuration}>{fmtTime(stage.duration)}</div>}
      </div>
    </div>
  );
}

function LogLine({ line, level = 'info' }: { line: string; level?: 'info' | 'warn' | 'error' | 'debug' }) {
  const colors = { info: '#e5e7eb', warn: '#fbbf24', error: '#f87171', debug: '#9ca3af' };
  return <div style={{ ...styles.logLine, color: colors[level] }}>{line}</div>;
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
  const [activeTab, setActiveTab] = useState<'overview' | 'queue' | 'pipeline' | 'database' | 'logs' | 'test'>('overview');
  const [autoRefresh, setAutoRefresh] = useState(true);
  const [refreshInterval, setRefreshInterval] = useState(3000);

  const [health, setHealth] = useState<HealthResponse | null>(null);
  const [queueStats, setQueueStats] = useState<QueueStats | null>(null);
  const [queueJobs, setQueueJobs] = useState<QueueJob[]>([]);
  const [workers, setWorkers] = useState<WorkerInfo[]>([]);
  const [dbStats, setDbStats] = useState<DbStats | null>(null);
  const [pipelineStages, setPipelineStages] = useState<PipelineStage[]>([]);
  const [fileTimeline, setFileTimeline] = useState<FileTimelineEvent[]>([]);
  const [logs, setLogs] = useState<string[]>([]);
  const [actionNotice, setActionNotice] = useState('');
  const [searchQuery, setSearchQuery] = useState('');
  const [searchResults, setSearchResults] = useState<SearchResult[] | null>(null);
  const [askQuestion, setAskQuestion] = useState('');
  const [askResult, setAskResult] = useState<AskResult | null>(null);
  const [loading, setLoading] = useState({ health: false, queue: false, db: false, pipeline: false, logs: false });
  const logRef = useRef<HTMLDivElement>(null);

  async function fetchJson<T>(url: string, init?: RequestInit): Promise<T | null> {
    try {
      const headers = init?.body
        ? { 'Content-Type': 'application/json', ...init.headers }
        : init?.headers;
      const res = await fetch(url, { ...init, headers });
      if (!res.ok) throw new Error(`${res.status} ${await res.text()}`);
      return (await res.json()) as T;
    } catch {
      return null;
    }
  }

  async function loadHealth() {
    setLoading((l) => ({ ...l, health: true }));
    const data = await fetchJson<HealthResponse>(`${API}/health`);
    setHealth(data);
    setLoading((l) => ({ ...l, health: false }));
  }

  async function loadQueue() {
    setLoading((l) => ({ ...l, queue: true }));
    const [stats, jobs, workerList] = await Promise.all([
      fetchJson<QueueStats>(`${ADMIN_API}/queue/stats`),
      fetchJson<QueueJob[]>(`${ADMIN_API}/queue/jobs?limit=50`),
      fetchJson<WorkerInfo[]>(`${ADMIN_API}/workers`),
    ]);
    if (stats) setQueueStats(stats);
    if (jobs) setQueueJobs(jobs);
    if (workerList) setWorkers(workerList);
    setLoading((l) => ({ ...l, queue: false }));
  }

  async function loadDb() {
    setLoading((l) => ({ ...l, db: true }));
    const data = await fetchJson<DbStats>(`${ADMIN_API}/db/stats`);
    if (data) setDbStats(data);
    setLoading((l) => ({ ...l, db: false }));
  }

  async function loadPipeline() {
    setLoading((l) => ({ ...l, pipeline: true }));
    const [stages, timeline] = await Promise.all([
      fetchJson<PipelineStage[]>(`${ADMIN_API}/pipeline/stages`),
      fetchJson<FileTimelineEvent[]>(`${ADMIN_API}/pipeline/timeline?limit=100`),
    ]);
    if (stages) setPipelineStages(stages);
    if (timeline) setFileTimeline(timeline);
    setLoading((l) => ({ ...l, pipeline: false }));
  }

  async function loadLogs() {
    setLoading((l) => ({ ...l, logs: true }));
    const data = await fetchJson<string[]>(`${ADMIN_API}/logs?lines=200`);
    if (data) setLogs(data);
    setLoading((l) => ({ ...l, logs: false }));
  }

  async function loadAll() {
    await Promise.all([loadHealth(), loadQueue(), loadDb(), loadPipeline(), loadLogs()]);
  }

  useEffect(() => {
    void loadAll();
    if (!autoRefresh) return;
    const id = window.setInterval(() => void loadAll(), refreshInterval);
    return () => window.clearInterval(id);
  }, [autoRefresh, refreshInterval]);

  useEffect(() => {
    if (activeTab === 'logs' && logRef.current) {
      logRef.current.scrollTop = logRef.current.scrollHeight;
    }
  }, [logs, activeTab]);

  async function handleSearch(e: FormEvent) {
    e.preventDefault();
    if (!searchQuery.trim()) return;
    const data = await fetchJson<{ results: SearchResult[] }>(`${API}/search`, {
      method: 'POST',
      body: JSON.stringify({ query: searchQuery, limit: 10, scope: 'all' }),
    });
    setSearchResults(data?.results ?? []);
  }

  async function handleAsk(e: FormEvent) {
    e.preventDefault();
    if (!askQuestion.trim()) return;
    const data = await fetchJson<AskResult>(`${API}/ask`, {
      method: 'POST',
      body: JSON.stringify({ question: askQuestion, limit: 10 }),
    });
    if (data) setAskResult(data);
  }

  async function retryJob(jobId: string) {
    setActionNotice('');
    try {
      const res = await fetch(`${ADMIN_API}/queue/jobs/${encodeURIComponent(jobId)}/retry`, { method: 'POST' });
      if (!res.ok) {
        const body = (await res.json().catch(() => null)) as { error?: string } | null;
        setActionNotice(body?.error ?? `Retry failed (HTTP ${res.status})`);
      }
    } catch (err) {
      setActionNotice(`Retry failed: ${String(err)}`);
    }
    void loadQueue();
  }

  async function clearCompleted() {
    setActionNotice('');
    await fetch(`${ADMIN_API}/queue/clean/completed`, { method: 'POST' });
    void loadQueue();
  }

  async function clearFailed() {
    setActionNotice('');
    await fetch(`${ADMIN_API}/queue/clean/failed`, { method: 'POST' });
    void loadQueue();
  }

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
      <header style={styles.header}>
        <div style={styles.titleRow}>
          <h2 style={styles.title}>🔍 Live System Monitor</h2>
          <div style={styles.statusPill}>
            {health?.ok ? '🟢 Healthy' : '🔴 Degraded'}
          </div>
        </div>
        <div style={styles.controls}>
          <label style={styles.toggle}>
            <input type="checkbox" checked={autoRefresh} onChange={(e) => setAutoRefresh(e.target.checked)} />
            Auto-refresh
          </label>
          <select value={refreshInterval} onChange={(e) => setRefreshInterval(Number(e.target.value))} style={styles.select}>
            <option value={1000}>1s</option>
            <option value={3000}>3s</option>
            <option value={5000}>5s</option>
            <option value={10000}>10s</option>
          </select>
          <button type="button" onClick={() => void loadAll()} disabled={Object.values(loading).some(Boolean)} style={styles.btnPrimary}>
            {Object.values(loading).some(Boolean) ? '⏳ Loading…' : '🔄 Refresh Now'}
          </button>
        </div>
      </header>

      <nav style={styles.tabs}>
        {tabs.map((t) => (
          <button
            type="button"
            key={t.key}
            style={{ ...styles.tab, ...(activeTab === t.key ? styles.tabActive : {}) }}
            onClick={() => setActiveTab(t.key)}
          >
            {t.label}
          </button>
        ))}
      </nav>

      {actionNotice && (
        <div style={styles.noticeBanner}>{actionNotice}</div>
      )}

      <main style={styles.main}>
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

        {activeTab === 'queue' && (
          <div style={styles.section}>
            <div style={styles.sectionHead}>
              <h3 style={styles.sectionTitle}>BullMQ Queue</h3>
              <div style={styles.queueActions}>
                <button type="button" onClick={() => void clearCompleted()} style={styles.btnGhost}>🗑️ Clear Completed</button>
                <button type="button" onClick={() => void clearFailed()} style={styles.btnGhost}>🗑️ Clear Failed</button>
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
                <thead>
                  <tr>
                    <th>Job ID</th><th>File</th><th>Status</th><th>Progress</th>
                    <th>Created</th><th>Duration</th><th>Actions</th>
                  </tr>
                </thead>
                <tbody>
                  {queueJobs.length === 0 ? (
                    <tr><td colSpan={7} style={styles.emptyCell}>No jobs in queue</td></tr>
                  ) : queueJobs.map((job) => (
                    <tr key={job.id} style={job.failedReason ? styles.failedRow : {}}>
                      <td style={styles.jobId} title={job.id}>{shortId(job.id)}</td>
                      <td style={styles.filename}>{job.data.filename} <span style={styles.mime}>({job.data.mime})</span></td>
                      <td>
                        <span style={{
                          ...styles.badge,
                          background: job.failedReason ? '#fee2e2' :
                            job.finishedOn ? '#dcfce7' : job.processedOn ? '#dbeafe' : '#fef3c7',
                          color: job.failedReason ? '#991b1b' :
                            job.finishedOn ? '#166534' : job.processedOn ? '#1e40af' : '#92400e',
                        }}>
                          {job.failedReason ? 'Failed' : job.finishedOn ? 'Done' : job.processedOn ? 'Running' : 'Waiting'}
                        </span>
                      </td>
                      <td>
                        <div style={styles.progressBar}>
                          <div style={{ ...styles.progressFill, width: `${job.progress}%` }} />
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
                          <button type="button" onClick={() => void retryJob(job.id)} style={styles.btnSmall}>🔁 Retry</button>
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
                  {workers.map((w) => (
                    <div key={w.id} style={styles.workerCard}>
                      <div style={styles.workerHead}>
                        <span style={styles.workerId} title={w.id}>{w.id}</span>
                        <span style={{ ...styles.badge, background: w.isRunning ? '#dcfce7' : '#fee2e2', color: w.isRunning ? '#166534' : '#991b1b' }}>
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

        {activeTab === 'pipeline' && (
          <div style={styles.section}>
            <h3 style={styles.sectionTitle}>Processing Pipeline</h3>
            <p style={styles.helpText}>Shows aggregated stages and timings across recent API &amp; worker runs</p>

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
                      <span style={{
                        ...styles.badge,
                        background: evt.status === 'failed' ? '#fee2e2' : evt.status === 'completed' ? '#dcfce7' : '#dbeafe',
                        color: evt.status === 'failed' ? '#991b1b' : evt.status === 'completed' ? '#166534' : '#1e40af',
                      }}>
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

        {activeTab === 'database' && (
          <div style={styles.section}>
            <h3 style={styles.sectionTitle}>Database Statistics</h3>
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

        {activeTab === 'logs' && (
          <div style={styles.section}>
            <div style={styles.sectionHead}>
              <h3 style={styles.sectionTitle}>Live Logs (last 200 lines)</h3>
              <button type="button" onClick={() => void loadLogs()} style={styles.btnGhost}>🔄 Refresh</button>
            </div>
            <div ref={logRef} style={styles.logContainer}>
              {logs.length === 0 ? (
                <EmptyState icon="📭" text="No logs recorded yet" />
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

        {activeTab === 'test' && (
          <div style={styles.section}>
            <h3 style={styles.sectionTitle}>Test API Endpoints</h3>

            <div style={styles.testCard}>
              <h4>🔍 Semantic Search</h4>
              <form onSubmit={handleSearch} style={styles.form}>
                <input
                  type="search"
                  value={searchQuery}
                  onChange={(e) => setSearchQuery(e.target.value)}
                  placeholder="e.g. customer with large invoice"
                  style={styles.input}
                  required
                />
                <button type="submit" style={styles.btnPrimary}>Search</button>
              </form>
              {searchResults && (
                <div style={styles.results}>
                  <h4>{searchResults.length} results</h4>
                  {searchResults.map((r, i) => (
                    <div key={i} style={styles.resultItem}>
                      <div style={styles.resultHead}>
                        <span style={{ ...styles.badge, background: r.kind === 'record' ? '#dbeafe' : '#fef3c7', color: r.kind === 'record' ? '#1e40af' : '#92400e' }}>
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
              <h4>❓ Ask Your Files (RAG)</h4>
              <form onSubmit={handleAsk} style={styles.form}>
                <input
                  type="search"
                  value={askQuestion}
                  onChange={(e) => setAskQuestion(e.target.value)}
                  placeholder="e.g. What is the total amount for Acme Corp?"
                  style={styles.input}
                  required
                />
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
              <h4>🩺 Health Check</h4>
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
  container: { fontFamily: 'inherit', width: '100%' },
  header: { display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '1.25rem', flexWrap: 'wrap', gap: '1rem' },
  titleRow: { display: 'flex', alignItems: 'center', gap: '0.75rem' },
  title: { margin: 0, fontSize: '1.35rem', fontWeight: 700, color: '#0f172a' },
  statusPill: { padding: '0.25rem 0.75rem', borderRadius: 999, fontSize: '0.8125rem', fontWeight: 600, background: 'rgba(255,255,255,0.75)', border: '1px solid rgba(148,163,184,0.25)' },
  controls: { display: 'flex', alignItems: 'center', gap: '0.75rem', flexWrap: 'wrap' },
  toggle: { display: 'flex', alignItems: 'center', gap: '0.375rem', fontSize: '0.875rem', cursor: 'pointer' },
  select: { padding: '0.375rem 0.75rem', borderRadius: 8, border: '1px solid #cbd5e1', background: 'white', fontSize: '0.875rem' },
  btnPrimary: { padding: '0.5rem 1rem', borderRadius: 8, border: 'none', background: '#6366f1', color: 'white', fontWeight: 600, cursor: 'pointer' },
  btnGhost: { padding: '0.5rem 0.875rem', borderRadius: 8, border: '1px solid #cbd5e1', background: 'white', cursor: 'pointer', fontSize: '0.8125rem' },
  btnSmall: { padding: '0.25rem 0.5rem', borderRadius: 6, border: '1px solid #6366f1', background: 'white', color: '#4f46e5', fontSize: '0.75rem', cursor: 'pointer' },
  noticeBanner: { marginBottom: '1rem', padding: '0.75rem 1rem', borderRadius: 10, background: '#fef2f2', border: '1px solid #fecaca', color: '#991b1b', fontSize: '0.875rem' },
  tabs: { display: 'flex', gap: '0.25rem', borderBottom: '1px solid rgba(148,163,184,0.25)', paddingBottom: '0.5rem', marginBottom: '1.25rem', flexWrap: 'wrap' },
  tab: { padding: '0.5rem 0.875rem', borderRadius: 8, border: 'none', background: 'transparent', cursor: 'pointer', fontSize: '0.875rem', color: '#475569', fontWeight: 500 },
  tabActive: { background: '#6366f1', color: 'white' },
  main: { minHeight: 360 },
  grid: { display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(180px, 1fr))', gap: '1rem', marginBottom: '1.5rem' },
  statCard: { background: 'rgba(255,255,255,0.8)', border: '1px solid rgba(148,163,184,0.25)', borderRadius: 12, padding: '1rem', boxShadow: '0 2px 8px rgba(0,0,0,0.04)' },
  statLabel: { fontSize: '0.75rem', fontWeight: 600, textTransform: 'uppercase', letterSpacing: '0.05em', marginBottom: '0.25rem' },
  statValue: { fontSize: '1.5rem', fontWeight: 700, color: '#0f172a' },
  statSub: { fontSize: '0.75rem', color: '#94a3b8', marginTop: '0.25rem' },
  section: { background: 'rgba(255,255,255,0.8)', border: '1px solid rgba(148,163,184,0.25)', borderRadius: 14, padding: '1.5rem' },
  sectionHead: { display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '1rem', flexWrap: 'wrap', gap: '0.5rem' },
  sectionTitle: { margin: 0, fontSize: '1.125rem', fontWeight: 700 },
  queueActions: { display: 'flex', gap: '0.5rem' },
  queueStats: { display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(120px, 1fr))', gap: '0.75rem', marginBottom: '1rem' },
  tableWrap: { overflowX: 'auto' },
  table: { width: '100%', borderCollapse: 'collapse', fontSize: '0.8125rem' },
  emptyCell: { textAlign: 'center', padding: '2rem', color: '#94a3b8' },
  failedRow: { background: '#fef2f2' },
  jobId: { fontFamily: 'monospace', fontSize: '0.75rem', color: '#64748b', padding: '0.5rem' },
  filename: { fontWeight: 500, padding: '0.5rem' },
  mime: { fontSize: '0.75rem', color: '#94a3b8', marginLeft: '0.25rem' },
  badge: { display: 'inline-block', padding: '0.125rem 0.5rem', borderRadius: 999, fontSize: '0.75rem', fontWeight: 600 },
  progressBar: { width: '90px', height: 6, background: '#e2e8f0', borderRadius: 3, overflow: 'hidden', display: 'inline-block', verticalAlign: 'middle' },
  progressFill: { height: '100%', background: '#6366f1', transition: 'width 0.3s' },
  progressText: { fontSize: '0.75rem', color: '#64748b', marginLeft: '0.5rem' },
  timestamp: { fontSize: '0.75rem', color: '#64748b', whiteSpace: 'nowrap' },
  workerSection: { marginTop: '1.5rem', paddingTop: '1.5rem', borderTop: '1px solid #e2e8f0' },
  subTitle: { margin: '0 0 1rem', fontSize: '1rem', fontWeight: 600 },
  workerGrid: { display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(220px, 1fr))', gap: '1rem' },
  workerCard: { background: '#f8fafc', border: '1px solid #e2e8f0', borderRadius: 10, padding: '1rem' },
  workerHead: { display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '0.75rem', gap: '0.5rem' },
  workerId: { fontFamily: 'monospace', fontSize: '0.75rem', color: '#475569', overflow: 'hidden', textOverflow: 'ellipsis' },
  workerStats: { display: 'flex', flexDirection: 'column', gap: '0.25rem', fontSize: '0.8125rem' },
  label: { color: '#64748b', marginRight: '0.5rem' },
  pipelineFlow: { display: 'flex', alignItems: 'center', gap: '0.5rem', flexWrap: 'wrap', marginBottom: '1.5rem', padding: '1rem', background: '#f8fafc', borderRadius: 10 },
  arrow: { fontSize: '1.25rem', color: '#94a3b8' },
  stageBadge: { display: 'flex', alignItems: 'center', gap: '0.5rem', padding: '0.5rem 0.75rem', background: 'white', border: '1px solid #e2e8f0', borderLeftWidth: 4, borderRadius: 8, minWidth: 130 },
  stageLabel: { fontWeight: 600, fontSize: '0.8125rem' },
  stageDuration: { fontSize: '0.75rem', color: '#64748b' },
  timeline: { display: 'flex', flexDirection: 'column', gap: '0.875rem' },
  timelineItem: { display: 'flex', gap: '0.875rem', position: 'relative' },
  timelineDot: { width: 12, height: 12, borderRadius: '50%', background: '#6366f1', border: '3px solid white', boxShadow: '0 0 0 1px #cbd5e1', flexShrink: 0, marginTop: '0.25rem' },
  timelineContent: { flex: 1 },
  timelineHead: { display: 'flex', alignItems: 'center', gap: '0.5rem', flexWrap: 'wrap', marginBottom: '0.2rem' },
  timelineStage: { fontWeight: 600, color: '#334155', fontSize: '0.875rem' },
  timelineDetails: { fontSize: '0.8125rem', color: '#64748b', fontFamily: 'monospace' },
  emptyState: { textAlign: 'center', padding: '2.5rem', color: '#94a3b8' },
  emptyIcon: { fontSize: '2.5rem', marginBottom: '0.5rem' },
  emptyText: { fontSize: '0.875rem' },
  dbGrid: { display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(180px, 1fr))', gap: '1rem', marginBottom: '1.5rem' },
  schemaCode: { background: '#0f172a', color: '#e2e8f0', padding: '1rem', borderRadius: 10, overflow: 'auto', fontSize: '0.75rem', lineHeight: 1.5 },
  logContainer: { background: '#0f172a', color: '#e2e8f0', padding: '1rem', borderRadius: 10, fontFamily: 'monospace', fontSize: '0.75rem', lineHeight: 1.6, maxHeight: 450, overflow: 'auto' },
  logLine: { padding: '0.15rem 0', borderBottom: '1px solid #1e293b' },
  testCard: { marginBottom: '1.25rem', padding: '1rem', background: '#f8fafc', border: '1px solid #e2e8f0', borderRadius: 10 },
  form: { display: 'flex', gap: '0.5rem', marginBottom: '1rem', flexWrap: 'wrap' },
  input: { flex: 1, minWidth: 200, padding: '0.5rem 0.75rem', border: '1px solid #cbd5e1', borderRadius: 8, fontSize: '0.875rem' },
  results: { display: 'flex', flexDirection: 'column', gap: '0.75rem' },
  resultItem: { background: 'white', border: '1px solid #e2e8f0', borderRadius: 8, padding: '0.75rem' },
  resultHead: { display: 'flex', alignItems: 'center', gap: '0.5rem', marginBottom: '0.5rem', flexWrap: 'wrap' },
  similarity: { fontSize: '0.75rem', color: '#64748b', marginLeft: 'auto' },
  resultJson: { margin: 0, fontSize: '0.75rem', maxHeight: 200, overflow: 'auto' },
  askResult: { background: 'white', border: '1px solid #e2e8f0', borderRadius: 8, padding: '1rem' },
  json: { background: '#0f172a', color: '#e2e8f0', padding: '1rem', borderRadius: 8, overflow: 'auto', fontSize: '0.75rem', maxHeight: 300 },
  helpText: { margin: '0.25rem 0 1rem', color: '#64748b', fontSize: '0.875rem' },
};
