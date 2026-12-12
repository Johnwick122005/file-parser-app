/** Admin / monitoring routes for the dashboard */
import type { FastifyInstance } from 'fastify';
import { Worker, Queue, Job } from 'bullmq';
import { redisConnection } from '../queue.js';
import { pool } from '../db.js';
import '../types.js';

interface QueueStats {
  waiting: number;
  active: number;
  completed: number;
  failed: number;
  delayed: number;
  paused: number;
}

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

/** In-memory pipeline stage tracker (per file) */
const pipelineTracker = new Map<number, {
  stages: Map<string, { status: PipelineStage['status']; start?: number; end?: number; details?: string }>;
  fileId: number;
  filename: string;
}>();

/** In-memory timeline log */
const timelineLog: FileTimelineEvent[] = [];
const MAX_TIMELINE = 500;

export function trackPipelineStart(fileId: number, filename: string) {
  pipelineTracker.set(fileId, { stages: new Map(), fileId, filename });
}

export function trackPipelineStage(
  fileId: number,
  stageKey: string,
  status: PipelineStage['status'],
  details?: string
) {
  const tracker = pipelineTracker.get(fileId);
  if (!tracker) return;

  const now = Date.now();
  const existing = tracker.stages.get(stageKey);

  if (status === 'running') {
    tracker.stages.set(stageKey, { status, start: now, details });
    addTimeline(fileId, tracker.filename, stageKey, 'started', details);
  } else if (status === 'done' || status === 'failed') {
    if (existing) {
      tracker.stages.set(stageKey, {
        ...existing,
        status,
        end: now,
        details: details ?? existing.details
      });
    }
    addTimeline(fileId, tracker.filename, stageKey, status === 'done' ? 'completed' : 'failed', details);
  } else if (status === 'skipped') {
    tracker.stages.set(stageKey, { status, details });
    addTimeline(fileId, tracker.filename, stageKey, 'completed', details + ' (skipped)');
  }
}

function addTimeline(fileId: number, filename: string, stage: string, status: FileTimelineEvent['status'], details?: string) {
  timelineLog.unshift({
    fileId,
    filename,
    timestamp: new Date().toISOString().replace('T', ' ').slice(0, 19),
    stage,
    status,
    details
  });
  if (timelineLog.length > MAX_TIMELINE) timelineLog.pop();
}

/** Get aggregated pipeline stages from recent files */
function getAggregatedStages(): PipelineStage[] {
  const stageOrder = [
    { key: 'detect', label: 'Detect Type', icon: '🔍' },
    { key: 'parse', label: 'Parse File', icon: '📄' },
    { key: 'ocr', label: 'OCR (if needed)', icon: '👁️' },
    { key: 'extract', label: 'LLM Extract', icon: '🤖' },
    { key: 'normalize', label: 'Normalize', icon: '🔧' },
    { key: 'validate', label: 'Validate', icon: '✅' },
    { key: 'embed', label: 'Embed', icon: '🔢' },
    { key: 'fuzzy', label: 'Fuzzy Dedup', icon: '🔄' },
    { key: 'persist', label: 'Persist to DB', icon: '💾' }
  ];

  const trackers = Array.from(pipelineTracker.values()).slice(-10); // last 10 files
  if (trackers.length === 0) return stageOrder.map(s => ({ ...s, status: 'pending' as const }));

  // Aggregate status across recent files
  return stageOrder.map(s => {
    const statuses = trackers.map(t => t.stages.get(s.key)?.status).filter(Boolean) as PipelineStage['status'][];
    if (statuses.length === 0) return { ...s, status: 'pending' as const };
    if (statuses.some(x => x === 'failed')) return { ...s, status: 'failed' as const };
    if (statuses.some(x => x === 'running')) return { ...s, status: 'running' as const };
    if (statuses.every(x => x === 'done')) return { ...s, status: 'done' as const };
    if (statuses.some(x => x === 'skipped')) return { ...s, status: 'skipped' as const };
    return { ...s, status: 'pending' as const };
  });
}

export async function adminRoutes(app: FastifyInstance) {
  // Queue stats
  app.get('/admin/queue/stats', async () => {
    const queue = new Queue('file-processing', { connection: redisConnection });
    const [waiting, active, completed, failed, delayed] = await Promise.all([
      queue.getWaitingCount(),
      queue.getActiveCount(),
      queue.getCompletedCount(),
      queue.getFailedCount(),
      queue.getDelayedCount(),
    ]);
    await queue.close();
    return { waiting, active, completed, failed, delayed, paused: 0 } satisfies QueueStats;
  });

  // Queue jobs (recent)
  app.get('/admin/queue/jobs', async (request) => {
    const { limit = '50' } = request.query as { limit?: string };
    const queue = new Queue('file-processing', { connection: redisConnection });
    const jobs = await queue.getJobs(['waiting', 'active', 'completed', 'failed', 'delayed'], 0, Number(limit) - 1);
    await queue.close();

    return jobs.map(job => ({
      id: job.id!,
      name: job.name,
      data: job.data as QueueJob['data'],
      progress: job.progress as number,
      timestamp: job.timestamp,
      processedOn: job.processedOn,
      finishedOn: job.finishedOn,
      failedReason: job.failedReason,
      returnvalue: job.returnvalue
    })) satisfies QueueJob[];
  });

  // Workers
  app.get('/admin/workers', async () => {
    const queue = new Queue('file-processing', { connection: redisConnection });
    const workers = await queue.getWorkers();
    await queue.close();

    return workers.map(w => {
      const opts = w.opts as { concurrency?: number | string } | undefined;
      const concurrency = opts?.concurrency ? Number(opts.concurrency) : 1;
      return {
        id: w.id,
        isRunning: true,
        concurrency,
        processed: 0,
        failed: 0
      };
    }) satisfies WorkerInfo[];
  });

  // Clean queue
  app.post('/admin/queue/clean/completed', async () => {
    const queue = new Queue('file-processing', { connection: redisConnection });
    await queue.clean(0, 1000, 'completed');
    await queue.close();
    return { ok: true };
  });

  app.post('/admin/queue/clean/failed', async () => {
    const queue = new Queue('file-processing', { connection: redisConnection });
    await queue.clean(0, 1000, 'failed');
    await queue.close();
    return { ok: true };
  });

  // Retry job
  app.post('/admin/queue/jobs/:id/retry', async (request) => {
    const { id } = request.params as { id: string };
    const queue = new Queue('file-processing', { connection: redisConnection });
    const job = await Job.fromId(queue, id);
    if (job) await job.retry();
    await queue.close();
    return { ok: true };
  });

  // Pipeline stages (aggregated)
  app.get('/admin/pipeline/stages', async () => {
    return getAggregatedStages();
  });

  // Pipeline timeline
  app.get('/admin/pipeline/timeline', async (request) => {
    const { limit = '100' } = request.query as { limit?: string };
    return timelineLog.slice(0, Number(limit));
  });

  // Database stats
  app.get('/admin/db/stats', async () => {
    const { rows } = await pool.query(`
      SELECT
        (SELECT COUNT(*) FROM uploaded_files) AS uploaded_files,
        (SELECT COUNT(*) FROM normalized_records) AS normalized_records,
        (SELECT COUNT(*) FROM document_text) AS document_texts,
        (SELECT COUNT(*) FROM quarantined_records) AS quarantined_rows,
        (SELECT COUNT(*) FROM record_embeddings) AS record_embeddings,
        (SELECT COALESCE(SUM(size_bytes), 0) FROM uploaded_files) AS total_size_bytes
    `);
    const r = rows[0];
    return {
      uploadedFiles: Number(r.uploaded_files),
      normalizedRecords: Number(r.normalized_records),
      documentTexts: Number(r.document_texts),
      quarantinedRows: Number(r.quarantined_rows),
      recordEmbeddings: Number(r.record_embeddings),
      totalSizeBytes: Number(r.total_size_bytes)
    } satisfies DbStats;
  });

  // Recent logs (from Fastify logger - we'll read from a log file or in-memory buffer)
  app.get('/admin/logs', async (request) => {
    const { lines = '200' } = request.query as { lines?: string };
    // In a real setup, you'd read from a log file or use a log aggregation service
    // For now, return a placeholder - you can extend this to read from a file
    return [
      `[${new Date().toISOString()}] INFO  Server started on port 3001`,
      `[${new Date().toISOString()}] INFO  Migrations applied`,
      `[${new Date().toISOString()}] INFO  Worker ready, concurrency: 2`,
      `[${new Date().toISOString()}] INFO  Waiting for jobs...`
    ].slice(0, Number(lines));
  });
}

// Exported at top of file (lines 75, 79)