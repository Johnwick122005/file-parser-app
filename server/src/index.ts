import 'dotenv/config';
import Fastify from 'fastify';
import cors from '@fastify/cors';
import multipart from '@fastify/multipart';
import { pool, runMigrations } from './db.js';
import { redisConnection, uploadQueue } from './queue.js';
import { uploadRoutes } from './routes/upload.js';
import { adminRoutes } from './routes/admin.js';
import { appendLog } from './tracking.js';

const app = Fastify({ logger: true });

const rawOrigin = process.env.CORS_ORIGIN ?? 'http://localhost:5173';
const corsOrigins = rawOrigin
  .split(',')
  .map((o) => o.trim())
  .filter(Boolean);

await app.register(cors, {
  origin: corsOrigins.length <= 1 ? (corsOrigins[0] ?? true) : corsOrigins,
});

const maxFileSizeMb = Number(process.env.MAX_FILE_SIZE_MB ?? 100);
await app.register(multipart, {
  limits: {
    fileSize: (Number.isFinite(maxFileSizeMb) && maxFileSizeMb > 0 ? maxFileSizeMb : 100) * 1024 * 1024,
    files: 1,
  },
});

// Make pool available to routes as app.pg
app.decorate('pg', pool);

app.register(uploadRoutes, { prefix: '/api' });
app.register(adminRoutes, { prefix: '/api/admin' });
// Backward-compatible mount for direct /admin calls
app.register(adminRoutes, { prefix: '/admin' });

const applied = await runMigrations();
app.log.info({ migrations: applied }, 'database migrations applied');
appendLog('INFO', 'server', `Database migrations applied (${applied.length} files)`);

const port = Number(process.env.PORT ?? 3001);
const host = process.env.HOST ?? '::';
try {
  await app.listen({ port, host });
} catch (err) {
  if (host !== '::') throw err;
  await app.listen({ port, host: '0.0.0.0' });
}

appendLog('INFO', 'server', `Fastify API listening on ${host}:${port}`);

let shuttingDown = false;
async function shutdown(signal: string) {
  if (shuttingDown) return;
  shuttingDown = true;
  app.log.info({ signal }, 'shutting down gracefully');
  appendLog('INFO', 'server', `Server shutting down (${signal})`);
  await app.close().catch(() => {});
  await uploadQueue.close().catch(() => {});
  await redisConnection.quit().catch(() => {});
  await pool.end().catch(() => {});
  process.exit(0);
}

process.once('SIGTERM', () => void shutdown('SIGTERM'));
process.once('SIGINT', () => void shutdown('SIGINT'));
