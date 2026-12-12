import 'dotenv/config';
import Fastify from 'fastify';
import cors from '@fastify/cors';
import multipart from '@fastify/multipart';
import { pool, runMigrations } from './db.js';
import { uploadRoutes } from './routes/upload.js';
import { adminRoutes } from './routes/admin.js';

const app = Fastify({ logger: true });

await app.register(cors, { origin: process.env.CORS_ORIGIN ?? 'http://localhost:5173' });
await app.register(multipart, {
  limits: { fileSize: Number(process.env.MAX_FILE_SIZE_MB ?? 25) * 1024 * 1024 },
});

// Make pool available to routes as app.pg
app.decorate('pg', pool);

app.register(uploadRoutes, { prefix: '/api' });
app.register(adminRoutes); // Admin/monitoring routes at /admin

const applied = await runMigrations();
app.log.info({ migrations: applied }, 'database migrations applied');

const port = Number(process.env.PORT ?? 3001);
const host = process.env.HOST ?? '::';
try {
  await app.listen({ port, host });
} catch (err) {
  if (host !== '::') throw err;
  await app.listen({ port, host: '0.0.0.0' });
}
