import 'dotenv/config';
import { readFile, rm } from 'node:fs/promises';
import { Worker } from 'bullmq';
import {
  runMigrations,
  markFileStatus,
  saveNormalizedRows,
  saveDocumentText,
  saveQuarantinedRows,
  saveRecordEmbeddings,
} from './db.js';
import { redisConnection, type UploadJobData } from './queue.js';
import { processBuffer } from './pipeline.js';
import { trackPipelineStart, trackPipelineStage } from './routes/admin.js';

await runMigrations();

const worker = new Worker<UploadJobData>(
  'file-processing',
  async (job) => {
    const { fileId, path, filename, mime } = job.data;
    await markFileStatus(fileId, 'processing');
    trackPipelineStart(fileId, filename);
    try {
      const buffer = await readFile(path);
      const result = await processBuffer(buffer, filename, mime, {
        embedRecords: true,
        embedDocument: true,
        fuzzy: true,
        checkDb: true,
        extract: true,
      }, { fileId, filename, trackStage: trackPipelineStage });

      if (result.kind === 'records') {
        await saveQuarantinedRows(fileId, result.quarantined ?? []);
        await saveNormalizedRows(fileId, result.rows ?? [], result.embeddings ?? []);
        await saveRecordEmbeddings(fileId, result.embeddings ?? []);
      } else {
        await saveDocumentText(
          fileId,
          result.text ?? '',
          (result.meta?.pageCount as number) ?? null,
          result.documentEmbedding,
        );
        await markFileStatus(fileId, 'parsed');
      }
    } catch (err) {
      await markFileStatus(fileId, 'failed', String(err));
      throw err;
    } finally {
      // Keep the file until the final attempt: BullMQ retries failed jobs.
      const maxAttempts = job.opts.attempts ?? 1;
      if (job.attemptsMade >= maxAttempts) await rm(path, { force: true });
    }
  },
  { connection: redisConnection, concurrency: Number(process.env.WORKER_CONCURRENCY ?? 2) },
);

worker.on('failed', (job, err) => {
  console.error(`[worker] job ${job?.id} failed:`, err);
});

console.log('[worker] ready, waiting for uploads');
