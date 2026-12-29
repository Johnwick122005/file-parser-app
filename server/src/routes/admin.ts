/** Admin / monitoring routes for the dashboard */
import { existsSync } from 'node:fs';
import type { FastifyInstance } from 'fastify';
import { Job } from 'bullmq';
import { uploadQueue } from '../queue.js';
import { pool } from '../db.js';
import {
  appendLog,
  getAggregatedStages,
  getFileStages,
  getPipelineTimeline,
  getRecentLogs,
  getWorkerStats,
  type FileTimelineEvent,
  type PipelineStage,
  type WorkerRuntimeStats,
} from '../tracking.js';
import '../types.js';

export { trackPipelineStart, trackPipelineStage } from '../tracking.js';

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

interface DbStats {
  uploadedFiles: number;
  normalizedRecords: number;
  documentTexts: number;
  quarantinedRows: number;
  recordEmbeddings: number;
  totalSizeBytes: number;
}

function clampInt(raw: string | undefined, fallback: number, min: number, max: number): number {
  if (raw === undefined || raw.trim() === '') return fallback;
  const n = Number(raw);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, Math.trunc(n)));
}

export async function adminRoutes(app: FastifyInstance) {
  const adminToken = process.env.ADMIN_TOKEN?.trim();
  if (adminToken) {
    app.addHook('onRequest', async (request, reply) => {
      const headerToken =
        request.headers['x-admin-token'] ??
        (typeof request.headers.authorization === 'string' &&
        request.headers.authorization.startsWith('Bearer ')
          ? request.headers.authorization.slice(7).trim()
          : undefined);
      if (headerToken !== adminToken) {
        return reply.code(401).send({ error: 'Unauthorized admin request' });
      }
    });
  }

  // Queue stats
  app.get('/queue/stats', async () => {
    const [waiting, active, completed, failed, delayed, paused] = await Promise.all([
      uploadQueue.getWaitingCount(),
      uploadQueue.getActiveCount(),
      uploadQueue.getCompletedCount(),
      uploadQueue.getFailedCount(),
      uploadQueue.getDelayedCount(),
      uploadQueue.isPaused().then((p) => (p ? 1 : 0)),
    ]);
    return { waiting, active, completed, failed, delayed, paused } satisfies QueueStats;
  });

  // Queue jobs (recent)
  app.get('/queue/jobs', async (request) => {
    const { limit } = request.query as { limit?: string };
    const safeLimit = clampInt(limit, 50, 1, 200);
    const jobs = await uploadQueue.getJobs(
      ['waiting', 'active', 'completed', 'failed', 'delayed'],
      0,
      safeLimit - 1,
    );

    return jobs.map((job) => ({
      id: String(job.id ?? ''),
      name: job.name,
      data: {
        fileId: job.data.fileId,
        filename: job.data.filename,
        mime: job.data.mime,
      },
      progress: typeof job.progress === 'number' ? job.progress : 0,
      timestamp: job.timestamp,
      processedOn: job.processedOn,
      finishedOn: job.finishedOn,
      failedReason: job.failedReason,
      returnvalue: job.returnvalue,
    })) satisfies QueueJob[];
  });

  // Workers (real worker metrics reported via Redis, with BullMQ client list fallback)
  app.get('/workers', async () => {
    const reported = await getWorkerStats();
    if (reported.length > 0) return reported satisfies WorkerRuntimeStats[];

    const clients = await uploadQueue.getWorkers();
    return clients.map((w) => ({
      id: w.id ?? w.name ?? 'worker',
      isRunning: true,
      concurrency: Number(process.env.WORKER_CONCURRENCY ?? 2) || 2,
      processed: 0,
      failed: 0,
    })) satisfies WorkerRuntimeStats[];
  });

  // Clean queue
  app.post('/queue/clean/completed', async () => {
    const removed = await uploadQueue.clean(0, 1000, 'completed');
    appendLog('INFO', 'admin', `Cleaned ${removed.length} completed job(s)`);
    return { ok: true, removed: removed.length };
  });

  app.post('/queue/clean/failed', async () => {
    const removed = await uploadQueue.clean(0, 1000, 'failed');
    appendLog('INFO', 'admin', `Cleaned ${removed.length} failed job(s)`);
    return { ok: true, removed: removed.length };
  });

  // Retry job
  app.post('/queue/jobs/:id/retry', async (request, reply) => {
    const { id } = request.params as { id: string };
    const job = await Job.fromId(uploadQueue, id);
    if (!job) {
      return reply.code(404).send({ ok: false, error: `Job ${id} not found` });
    }
    if (!job.data?.path || !existsSync(job.data.path)) {
      return reply
        .code(410)
        .send({ ok: false, error: 'Upload file is no longer on disk; please re-upload the file.' });
    }
    await job.retry();
    appendLog('INFO', 'admin', `Retried job ${id} (file #${job.data.fileId})`);
    return { ok: true };
  });

  // Pipeline stages (aggregated from Redis across server + worker)
  app.get('/pipeline/stages', async (): Promise<PipelineStage[]> => {
    return getAggregatedStages();
  });

  // Live pipeline state + full PostgreSQL rows/document for a specific uploaded file
  app.get('/pipeline/file/:id', async (request, reply) => {
    const { id } = request.params as { id: string };
    const { limit } = request.query as { limit?: string };
    const rowLimit = clampInt(limit, 500, 1, 5000);
    const fileId = Number(id);
    if (!Number.isInteger(fileId) || fileId <= 0) {
      return reply.code(400).send({ error: 'Invalid file id' });
    }

    const [fileRes, redisStages, recRes, quarRes, docRes, countsRes] = await Promise.all([
      pool.query(
        `SELECT id, filename, mime_type, size_bytes, status, error, created_at, parsed_json
         FROM uploaded_files WHERE id = $1`,
        [fileId],
      ),
      getFileStages(fileId),
      pool.query(
        `SELECT row_number, data FROM normalized_records
         WHERE file_id = $1 ORDER BY row_number LIMIT $2`,
        [fileId, rowLimit],
      ),
      pool.query(
        `SELECT row_number, data, reasons FROM quarantined_records
         WHERE file_id = $1 ORDER BY row_number LIMIT $2`,
        [fileId, rowLimit],
      ),
      pool.query(
        `SELECT content, page_count, length(content) AS total_chars
         FROM document_text WHERE file_id = $1`,
        [fileId],
      ),
      pool.query(
        `SELECT
           (SELECT COUNT(*) FROM normalized_records) AS total_db_records,
           (SELECT COUNT(*) FROM normalized_records WHERE file_id = $1) AS file_records,
           (SELECT COUNT(*) FROM quarantined_records WHERE file_id = $1) AS file_quarantined,
           (SELECT COUNT(*) FROM document_chunks WHERE file_id = $1) AS file_chunks`,
        [fileId],
      ),
    ]);

    if (fileRes.rows.length === 0) {
      return reply.code(404).send({ error: `File #${fileId} not found` });
    }

    const file = fileRes.rows[0] as {
      id: string;
      filename: string;
      mime_type: string;
      size_bytes: string;
      status: string;
      error: string | null;
      created_at: string;
      parsed_json: Record<string, unknown> | null;
    };

    // If Redis stage tracking has expired or hasn't started yet, infer stage status from DB status.
    let stages = redisStages.stages;
    if (!redisStages.found) {
      const lowerMime = (file.mime_type || '').toLowerCase();
      const lowerName = (file.filename || '').toLowerCase();
      const isImage =
        lowerMime.startsWith('image/') ||
        /\.(png|jpe?g|webp|bmp|tiff?|gif)$/.test(lowerName);
      const isPdf = lowerMime.includes('pdf') || lowerName.endsWith('.pdf');
      const mayUseOcr = isImage || (isPdf && file.status === 'normalized');

      if (file.status === 'normalized' || file.status === 'parsed') {
        stages = stages.map((s) => {
          const skipForDoc =
            file.status === 'parsed' && ['normalize', 'validate', 'fuzzy'].includes(s.key);
          const skipOcr = s.key === 'ocr' && !mayUseOcr;
          const skipExtract = s.key === 'extract' && !(mayUseOcr && file.status === 'normalized');
          const skipped = skipForDoc || skipOcr || skipExtract;
          return {
            ...s,
            status: skipped ? 'skipped' : 'done',
            details: skipped ? 'Not used for this file type' : 'Completed (loaded from PostgreSQL)',
          };
        });
      } else if (file.status === 'failed') {
        stages = stages.map((s) =>
          s.key === 'persist' ? { ...s, status: 'failed', details: file.error ?? 'Failed' } : s,
        );
      }
    }

    const uploadStage: PipelineStage = {
      key: 'upload',
      label: 'Upload & Queue',
      icon: '⬆️',
      status: 'done',
      details: `fileId=#${file.id}, mime=${file.mime_type}, size=${file.size_bytes}B`,
    };

    const doc = docRes.rows[0] as { content: string; page_count: number | null; total_chars: number } | undefined;
    const counts = countsRes.rows[0] as {
      total_db_records: string;
      file_records: string;
      file_quarantined: string;
      file_chunks: string;
    };

    return {
      file: {
        id: Number(file.id),
        filename: file.filename,
        mimeType: file.mime_type,
        sizeBytes: Number(file.size_bytes),
        status: file.status,
        error: file.error,
        createdAt: file.created_at,
      },
      stages: [uploadStage, ...stages],
      parsedJson: file.parsed_json ?? null,
      records: recRes.rows.map((r: { row_number: number; data: Record<string, unknown> }) => ({
        rowNumber: r.row_number,
        data: r.data,
      })),
      quarantined: quarRes.rows.map(
        (r: { row_number: number; data: Record<string, unknown>; reasons: Array<{ field: string; message: string }> }) => ({
          rowNumber: r.row_number,
          data: r.data,
          reasons: r.reasons,
        }),
      ),
      document: doc
        ? {
            content: doc.content,
            pageCount: doc.page_count,
            totalChars: Number(doc.total_chars),
            chunkCount: Number(counts.file_chunks),
          }
        : null,
      totalFileRecords: Number(counts.file_records),
      totalFileQuarantined: Number(counts.file_quarantined),
      totalDbRecords: Number(counts.total_db_records),
    };
  });

  // Pipeline timeline (from Redis across server + worker)
  app.get('/pipeline/timeline', async (request): Promise<FileTimelineEvent[]> => {
    const { limit } = request.query as { limit?: string };
    return getPipelineTimeline(clampInt(limit, 100, 1, 500));
  });

  // Database stats
  app.get('/db/stats', async () => {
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
      totalSizeBytes: Number(r.total_size_bytes),
    } satisfies DbStats;
  });

  // Recent real server & worker logs stored in Redis
  app.get('/logs', async (request) => {
    const { lines } = request.query as { lines?: string };
    return getRecentLogs(clampInt(lines, 200, 1, 500));
  });
}
