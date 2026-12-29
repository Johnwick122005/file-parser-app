import 'dotenv/config';
import { randomUUID } from 'node:crypto';
import { readFile, rm } from 'node:fs/promises';
import { Worker } from 'bullmq';
import {
  pool,
  runMigrations,
  markFileStatus,
  saveParsedRecords,
  saveDocumentText,
} from './db.js';
import { redisConnection, uploadQueue, type UploadJobData } from './queue.js';
import { processBuffer } from './pipeline.js';
import {
  appendLog,
  removeWorkerState,
  reportWorkerState,
  trackPipelineStart,
  trackPipelineStage,
} from './tracking.js';
import { setOcrProvider } from './parser/ocr.js';
import { HostedOcr } from './parser/hostedOcr.js';

await runMigrations();

// Initialize hosted OCR provider if API key is configured
if (process.env.OCRIA_API_KEY) {
  const hostedOcr = new HostedOcr({
    baseUrl: process.env.OCRIA_BASE_URL ?? 'https://api.ocria.ai/v1',
    apiKey: process.env.OCRIA_API_KEY,
    model: process.env.OCRIA_MODEL,
    timeoutMs: Number(process.env.OCR_TIMEOUT_MS ?? 120_000),
  });
  setOcrProvider(hostedOcr);
  appendLog('INFO', 'worker', 'Using hosted OCRia provider');
  console.log('[worker] Using hosted OCRia provider');
} else {
  appendLog('INFO', 'worker', 'Using local OCR (Tesseract/LiteParse)');
  console.log('[worker] Using local OCR (Tesseract/LiteParse)');
}

const concurrency = Math.max(1, Math.trunc(Number(process.env.WORKER_CONCURRENCY ?? 4) || 4));
const workerId = `worker-${process.pid}-${randomUUID().slice(0, 6)}`;
let processedCount = 0;
let failedCount = 0;

function publishStats(isRunning = true) {
  reportWorkerState(workerId, {
    isRunning,
    concurrency,
    processed: processedCount,
    failed: failedCount,
  });
}

const worker = new Worker<UploadJobData>(
  'file-processing',
  async (job) => {
    const { fileId, path, filename, mime } = job.data;
    await markFileStatus(fileId, 'processing');
    trackPipelineStart(fileId, filename);
    appendLog('INFO', 'worker', `Processing job ${job.id} for file #${fileId} (${filename})`);

    let succeeded = false;
    try {
      await job.updateProgress(10);
      const buffer = await readFile(path);
      await job.updateProgress(25);

      const result = await processBuffer(
        buffer,
        filename,
        mime,
        {
          embedRecords: true,
          embedDocument: true,
          fuzzy: true,
          checkDb: true,
          extract: true,
        },
        { fileId, filename, trackStage: trackPipelineStage },
      );

      await job.updateProgress(80);
      trackPipelineStage(
        fileId,
        'persist',
        'running',
        result.kind === 'records'
          ? `Persisting ${result.rows?.length ?? 0} rows and ${result.quarantined?.length ?? 0} quarantined rows`
          : 'Persisting document to database',
      );

      if (result.kind === 'records') {
        await saveParsedRecords(
          fileId,
          result.rows ?? [],
          result.embeddings ?? [],
          result.quarantined ?? [],
          result.rowNumbers,
          result.parsedJson as unknown as Record<string, unknown>,
          result.text
            ? {
                content: result.text,
                pageCount: (result.meta?.pageCount as number) ?? null,
                embedding: result.documentEmbedding,
                chunks: result.documentChunks,
              }
            : undefined,
        );
      } else {
        await saveDocumentText(
          fileId,
          result.text ?? '',
          (result.meta?.pageCount as number) ?? null,
          result.documentEmbedding,
          result.parsedJson as unknown as Record<string, unknown>,
          result.documentChunks,
        );
      }

      trackPipelineStage(fileId, 'persist', 'done', 'Saved to PostgreSQL');
      await job.updateProgress(100);
      succeeded = true;
      processedCount += 1;
      publishStats(true);
      appendLog('INFO', 'worker', `Completed job ${job.id} for file #${fileId} (${filename})`);
    } catch (err) {
      failedCount += 1;
      publishStats(true);
      trackPipelineStage(fileId, 'persist', 'failed', String(err).slice(0, 200));
      await markFileStatus(fileId, 'failed', String(err)).catch(() => {});
      appendLog('ERROR', 'worker', `Failed job ${job.id} for file #${fileId}: ${String(err).slice(0, 200)}`);
      throw err;
    } finally {
      // BullMQ increments job.attemptsMade AFTER the processor exits,
      // so the current attempt index is job.attemptsMade + 1.
      const maxAttempts = job.opts.attempts ?? 1;
      const isFinalAttempt = job.attemptsMade + 1 >= maxAttempts;
      if (succeeded || isFinalAttempt) {
        await rm(path, { force: true }).catch(() => {});
      }
    }
  },
  { connection: redisConnection, concurrency },
);

worker.on('failed', (job, err) => {
  console.error(`[worker] job ${job?.id} failed:`, err);
});

publishStats(true);
const heartbeat = setInterval(() => publishStats(true), 15_000);
heartbeat.unref();

appendLog('INFO', 'worker', `Worker ${workerId} ready (concurrency=${concurrency})`);
console.log(`[worker] ${workerId} ready (concurrency=${concurrency}), waiting for uploads`);

let shuttingDown = false;
async function shutdown(signal: string) {
  if (shuttingDown) return;
  shuttingDown = true;
  clearInterval(heartbeat);
  console.log(`[worker] received ${signal}, shutting down gracefully...`);
  appendLog('INFO', 'worker', `Worker ${workerId} shutting down (${signal})`);
  removeWorkerState(workerId);
  await worker.close().catch(() => {});
  await uploadQueue.close().catch(() => {});
  await redisConnection.quit().catch(() => {});
  await pool.end().catch(() => {});
  process.exit(0);
}

process.once('SIGTERM', () => void shutdown('SIGTERM'));
process.once('SIGINT', () => void shutdown('SIGINT'));
