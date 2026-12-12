import 'dotenv/config';
import { Redis } from 'ioredis';
import { Queue } from 'bullmq';

const url = process.env.REDIS_URL ?? 'redis://localhost:6379';

export const redisConnection = new Redis(url, { maxRetriesPerRequest: null });

export interface UploadJobData {
  fileId: number;
  path: string;
  filename: string;
  mime: string;
}

export const uploadQueue = new Queue<UploadJobData>('file-processing', {
  connection: redisConnection,
});

export async function enqueueUpload(data: UploadJobData) {
  return uploadQueue.add('process-file', data, {
    attempts: 2,
    backoff: { type: 'exponential', delay: 3000 },
    removeOnComplete: { age: 3600, count: 500 },
    removeOnFail: { age: 86400 },
  });
}
