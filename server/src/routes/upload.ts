import type { FastifyInstance } from 'fastify';
import { randomUUID } from 'node:crypto';
import { mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { z } from 'zod';
import { detectKind } from '../parser/detect.js';
import { processBuffer } from '../pipeline.js';
import { embed, toVector, embeddingDimension, embeddingModel } from '../ai/embeddings.js';
import { enqueueUpload } from '../queue.js';
import {
  createFileRecord,
  markFileStatus,
  listRecords,
  searchSimilar,
  getPreviewRows,
} from '../db.js';
import { ollamaChat, ollamaStatus, CHAT_MODEL } from '../ai/ollama.js';
import { trackPipelineStart, trackPipelineStage } from '../routes/admin.js';
import '../types.js';

const SearchBody = z.object({
  query: z.string().min(1).max(1000),
  limit: z.number().int().min(1).max(50).optional().default(10),
  scope: z.enum(['all', 'records', 'documents']).optional().default('all'),
});

const AskBody = z.object({
  question: z.string().min(1).max(2000),
  fileIds: z.array(z.number().int().positive()).max(20).optional(),
  limit: z.number().int().min(1).max(30).optional().default(10),
});

const PREVIEW_ROWS = 50;
const ALLOWED_EXT = new Set([
  'csv', 'tsv', 'xlsx', 'xls', 'ods', 'json', 'pdf', 'docx', 'doc', 'txt',
  'png', 'jpg', 'jpeg', 'webp', 'bmp', 'tif', 'tiff', 'gif',
]);

/** Client-facing errors are deliberately short; full details stay in server logs. */
function safeError(err: unknown): string {
  return String(err).slice(0, 200);
}

export async function uploadRoutes(app: FastifyInstance) {
  app.get('/health', async (_request, reply) => {
    try {
      await app.pg.query('SELECT 1');
      const ollama = await ollamaStatus();
      return {
        ok: true,
        database: 'up',
        embedding: { model: embeddingModel(), dimension: embeddingDimension() },
        ollama,
      };
    } catch (err) {
      return reply.code(503).send({ ok: false, database: 'down', error: String(err) });
    }
  });

  // Upload goes onto the Redis/BullMQ queue; parsing happens in the worker container.
  app.post('/upload', async (request, reply) => {
    const file = await request.file();
    if (!file) return reply.code(400).send({ error: 'No file provided' });

    const ext = file.filename.toLowerCase().split('.').pop() ?? '';
    if (ext && !ALLOWED_EXT.has(ext)) {
      return reply.code(415).send({ error: `Unsupported file extension: ${ext}` });
    }

    const buffer = await file.toBuffer();
    if (buffer.length === 0) return reply.code(400).send({ error: 'Empty file' });

    const rec = await createFileRecord(file.filename, file.mimetype, buffer.length);
    await markFileStatus(rec.id, 'queued');

    const uploadDir = process.env.UPLOAD_DIR ?? path.join(tmpdir(), 'fileparser-uploads');
    await mkdir(uploadDir, { recursive: true });
    const filePath = path.join(uploadDir, `${rec.id}-${randomUUID()}`);
    await writeFile(filePath, buffer);

    try {
      await enqueueUpload({
        fileId: rec.id,
        path: filePath,
        filename: file.filename,
        mime: file.mimetype,
      });
    } catch (err) {
      await rm(filePath, { force: true });
      await markFileStatus(rec.id, 'failed', String(err));
      return reply.code(503).send({ fileId: rec.id, error: 'Queue unavailable. Please retry.' });
    }

    // detectKind reports 'tsv' (and 'excel' for .ods) as distinct kinds.
    const detected = detectKind(file.mimetype, file.filename, buffer);
    return reply.code(202).send({ fileId: rec.id, status: 'queued', detected });
  });

  // Parse + normalize + validate without saving anything.
  app.post('/preview', async (request, reply) => {
    const file = await request.file();
    if (!file) return reply.code(400).send({ error: 'No file provided' });
    const extract = (request.query as { extract?: string }).extract !== 'false';
    const buffer = await file.toBuffer();
    const previewFileId = -Date.now(); // negative ID for preview tracking
    trackPipelineStart(previewFileId, `[PREVIEW] ${file.filename}`);
    try {
      const result = await processBuffer(buffer, file.filename, file.mimetype, {
        embedRecords: false,
        embedDocument: false,
        fuzzy: false,
        checkDb: false,
        extract,
      }, { fileId: previewFileId, filename: `[PREVIEW] ${file.filename}`, trackStage: trackPipelineStage });
      return reply.send({
        detected: result.detected,
        kind: result.kind,
        extracted: Boolean(result.extracted),
        headers: result.rows?.[0] ? Object.keys(result.rows[0]) : [],
        count: result.rows?.length ?? 0,
        dropped: result.dropped ?? 0,
        rows: result.rows?.slice(0, PREVIEW_ROWS) ?? [],
        quarantined: result.quarantined?.slice(0, PREVIEW_ROWS) ?? [],
        chars: result.text?.length ?? 0,
        meta: result.meta,
      });
    } catch (err) {
      app.log.error({ err }, 'preview failed');
      return reply.code(422).send({ error: safeError(err) });
    }
  });

  app.post('/search', async (request, reply) => {
    const parsedBody = SearchBody.safeParse(request.body);
    if (!parsedBody.success) {
      return reply.code(400).send({
        error: 'Invalid search request',
        details: z.flattenError(parsedBody.error),
      });
    }
    const { query, limit, scope } = parsedBody.data;
    try {
      const [vector] = await embed([query]);
      const results = await searchSimilar(vector, limit, scope);
      return reply.send({ query, count: results.length, results });
    } catch (err) {
      app.log.error({ err }, 'search failed');
      return reply.code(422).send({ error: safeError(err) });
    }
  });

  app.post('/ask', async (request, reply) => {
    const parsedBody = AskBody.safeParse(request.body);
    if (!parsedBody.success) {
      return reply.code(400).send({ error: 'Invalid ask request', details: z.flattenError(parsedBody.error) });
    }
    const { question, fileIds, limit } = parsedBody.data;
    try {
      const [qvec] = await embed([question]);
      const vectorLiteral = toVector(qvec);
      const filtered = Boolean(fileIds?.length);
      const fileFilter = filtered ? 'AND file_id = ANY($3)' : '';
      const params: unknown[] = filtered ? [vectorLiteral, limit, fileIds] : [vectorLiteral, limit];

      const { rows } = await app.pg.query(
        `SELECT 'record' AS kind, n.id, n.file_id, n.data AS payload,
                1 - (n.embedding <=> $1::vector) AS similarity
         FROM normalized_records n
         WHERE n.embedding IS NOT NULL ${fileFilter}
         UNION ALL
         SELECT 'document' AS kind, d.file_id AS id, d.file_id,
                jsonb_build_object('content', left(d.content, 1500)) AS payload,
                1 - (d.embedding <=> $1::vector) AS similarity
         FROM document_text d
         WHERE d.embedding IS NOT NULL ${fileFilter}
         ORDER BY similarity DESC LIMIT $2`,
        params,
      );

      if (rows.length === 0) {
        return reply.send({ question, answer: 'No relevant content found in uploaded files.', sources: [] });
      }

      const contextParts = rows.map((r: { kind: string; id: string; file_id: string; payload: { content?: string } }, i: number) => {
        const label = `${r.kind} #${r.id} (file ${r.file_id})`;
        const content = r.kind === 'record' ? JSON.stringify(r.payload) : (r.payload.content ?? '');
        return `[${i + 1}] ${label}\n${content}`;
      }).join('\n\n');

      const answer = await ollamaChat([
        {
          role: 'system',
          content: 'Answer using ONLY the provided context. If the answer is not present, say so. Cite sources like [1], [2] inline.',
        },
        { role: 'user', content: `Context:\n${contextParts}\n\nQuestion: ${question}` },
      ]);

      return reply.send({
        question,
        answer,
        sources: rows.map((r: { kind: string; id: string; file_id: string; similarity: number }) => ({
          kind: r.kind,
          id: r.id,
          fileId: r.file_id,
          similarity: Number(r.similarity).toFixed(3),
        })),
        model: CHAT_MODEL,
      });
    } catch (err) {
      app.log.error({ err }, 'ask failed');
      return reply.code(422).send({ error: safeError(err) });
    }
  });

  app.get('/records', async (request) => {
    const { limit } = request.query as { limit?: string };
    const parsed = Number(limit);
    return listRecords(Number.isFinite(parsed) ? Math.min(200, Math.max(1, parsed)) : 100);
  });

  app.get('/records/:id/rows', async (request, reply) => {
    const { id } = request.params as { id: string };
    const fileId = Number(id);
    if (!Number.isInteger(fileId) || fileId <= 0) {
      return reply.code(400).send({ error: 'Invalid file id' });
    }
    return { fileId, rows: await getPreviewRows(fileId, PREVIEW_ROWS * 2) };
  });
}
