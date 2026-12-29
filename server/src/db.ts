import { readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { toVector } from './ai/embeddings.js';

const MIGRATION_LOCK_KEY = 74829104;

export const pool = new pg.Pool({
  connectionString: process.env.DATABASE_URL,
  max: Math.max(10, Math.trunc(Number(process.env.DB_POOL_MAX ?? 20) || 20)),
  connectionTimeoutMillis: Number(process.env.DB_CONNECTION_TIMEOUT_MS ?? 10_000),
  query_timeout: Number(process.env.DB_QUERY_TIMEOUT_MS ?? 300_000),
});

/** Applies every migrations/*.sql file on startup (idempotent, advisory-locked across server & worker). */
export async function runMigrations(): Promise<string[]> {
  const here = path.dirname(fileURLToPath(import.meta.url));
  const dir = path.resolve(here, '..', 'migrations');
  const files = readdirSync(dir).filter((f) => f.endsWith('.sql')).sort();
  const client = await pool.connect();
  try {
    await client.query('SELECT pg_advisory_lock($1)', [MIGRATION_LOCK_KEY]);
    for (const file of files) {
      await client.query(readFileSync(path.join(dir, file), 'utf8'));
    }
    return files;
  } finally {
    await client.query('SELECT pg_advisory_unlock($1)', [MIGRATION_LOCK_KEY]).catch(() => {});
    client.release();
  }
}

export interface FileRecord {
  id: number;
  status: string;
}

export async function createFileRecord(
  filename: string,
  mimeType: string,
  sizeBytes: number,
): Promise<FileRecord> {
  const { rows } = await pool.query(
    `INSERT INTO uploaded_files (filename, mime_type, size_bytes)
     VALUES ($1, $2, $3) RETURNING id, status`,
    [filename, mimeType, sizeBytes],
  );
  return { id: Number(rows[0].id), status: rows[0].status };
}

export interface QuarantineItem {
  row: Record<string, unknown>;
  issues: { field: string; message: string }[];
  rowNumber?: number;
}

export interface DocumentChunkItem {
  chunkIndex: number;
  pageNumber?: number | null;
  content: string;
  embedding?: number[];
}

export interface DocumentPayload {
  content: string;
  pageCount: number | null;
  embedding?: number[];
  chunks?: DocumentChunkItem[];
}

async function insertDocumentInTx(
  client: pg.PoolClient,
  fileId: number,
  doc: DocumentPayload,
) {
  await client.query(
    `INSERT INTO document_text (file_id, content, page_count, embedding) VALUES ($1, $2, $3, $4::vector)
     ON CONFLICT (file_id) DO UPDATE
       SET content = EXCLUDED.content,
           page_count = EXCLUDED.page_count,
           embedding = EXCLUDED.embedding`,
    [fileId, doc.content, doc.pageCount, doc.embedding && doc.embedding.length > 0 ? toVector(doc.embedding) : null],
  );

  await client.query(`DELETE FROM document_chunks WHERE file_id = $1`, [fileId]);

  const chunks = doc.chunks ?? [];
  const CHUNK_BATCH = 200;
  for (let start = 0; start < chunks.length; start += CHUNK_BATCH) {
    const batch = chunks.slice(start, start + CHUNK_BATCH);
    const values: unknown[] = [];
    const tuples = batch.map((c, j) => {
      const base = j * 5 + 1;
      const vec = c.embedding && c.embedding.length > 0 ? toVector(c.embedding) : null;
      values.push(fileId, c.chunkIndex, c.pageNumber ?? null, c.content, vec);
      return `($${base},$${base + 1},$${base + 2},$${base + 3},$${base + 4}::vector)`;
    });
    await client.query(
      `INSERT INTO document_chunks (file_id, chunk_index, page_number, content, embedding) VALUES ${tuples.join(',')}`,
      values,
    );
  }
}

/**
 * Atomically replaces and persists normalized rows, quarantined rows, embeddings,
 * optional full document_text + document_chunks (never discarding document text when LLM extracts records),
 * and parsed_json snapshot in one transaction.
 */
export async function saveParsedRecords(
  fileId: number,
  rows: Record<string, unknown>[],
  embeddings: number[][] = [],
  quarantined: QuarantineItem[] = [],
  rowNumbers?: number[],
  parsedJson?: Record<string, unknown>,
  document?: DocumentPayload,
) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');

    // Clear prior attempt rows so BullMQ retries are strictly idempotent.
    await client.query(`DELETE FROM normalized_records WHERE file_id = $1`, [fileId]);
    await client.query(`DELETE FROM quarantined_records WHERE file_id = $1`, [fileId]);
    await client.query(`DELETE FROM record_embeddings WHERE file_id = $1`, [fileId]);

    const CHUNK = 500;

    for (let start = 0; start < quarantined.length; start += CHUNK) {
      const chunk = quarantined.slice(start, start + CHUNK);
      const values: unknown[] = [];
      const tuples = chunk.map((item, j) => {
        const base = j * 4 + 1;
        values.push(
          fileId,
          item.rowNumber ?? start + j + 1,
          JSON.stringify(item.row),
          JSON.stringify(item.issues),
        );
        return `($${base},$${base + 1},$${base + 2},$${base + 3})`;
      });
      await client.query(
        `INSERT INTO quarantined_records (file_id, row_number, data, reasons) VALUES ${tuples.join(',')}`,
        values,
      );
    }

    for (let start = 0; start < rows.length; start += CHUNK) {
      const chunk = rows.slice(start, start + CHUNK);
      const values: unknown[] = [];
      const tuples = chunk.map((row, j) => {
        const idx = start + j;
        const base = j * 4 + 1;
        const vec = embeddings[idx];
        values.push(
          fileId,
          rowNumbers?.[idx] ?? idx + 1,
          JSON.stringify(row),
          vec && vec.length > 0 ? toVector(vec) : null,
        );
        return `($${base},$${base + 1},$${base + 2},$${base + 3}::vector)`;
      });
      await client.query(
        `INSERT INTO normalized_records (file_id, row_number, data, embedding) VALUES ${tuples.join(',')}`,
        values,
      );
    }

    const validEmbeddings: { rowNumber: number; vector: number[] }[] = [];
    for (let i = 0; i < embeddings.length; i++) {
      if (embeddings[i] && embeddings[i].length > 0) {
        validEmbeddings.push({ rowNumber: rowNumbers?.[i] ?? i + 1, vector: embeddings[i] });
      }
    }

    for (let start = 0; start < validEmbeddings.length; start += CHUNK) {
      const chunk = validEmbeddings.slice(start, start + CHUNK);
      const values: unknown[] = [];
      const tuples = chunk.map((item, j) => {
        const base = j * 3 + 1;
        values.push(fileId, item.rowNumber, toVector(item.vector));
        return `($${base},$${base + 1},$${base + 2}::vector)`;
      });
      await client.query(
        `INSERT INTO record_embeddings (file_id, row_number, embedding) VALUES ${tuples.join(',')}`,
        values,
      );
    }

    if (document && document.content.length > 0) {
      await insertDocumentInTx(client, fileId, document);
    }

    await client.query(
      `UPDATE uploaded_files
       SET status = 'normalized', error = NULL, parsed_json = COALESCE($2::jsonb, parsed_json)
       WHERE id = $1`,
      [fileId, parsedJson ? JSON.stringify(parsedJson) : null],
    );
    await client.query('COMMIT');
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

export async function saveNormalizedRows(
  fileId: number,
  rows: Record<string, unknown>[],
  embeddings: number[][] = [],
) {
  await saveParsedRecords(fileId, rows, embeddings, []);
}

/** Atomically persists full document_text, all document_chunks, parsed_json snapshot, and marks parsed. */
export async function saveDocumentText(
  fileId: number,
  content: string,
  pageCount: number | null,
  embedding?: number[],
  parsedJson?: Record<string, unknown>,
  chunks?: DocumentChunkItem[],
) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await insertDocumentInTx(client, fileId, { content, pageCount, embedding, chunks });
    await client.query(
      `UPDATE uploaded_files
       SET status = 'parsed', error = NULL, parsed_json = COALESCE($2::jsonb, parsed_json)
       WHERE id = $1`,
      [fileId, parsedJson ? JSON.stringify(parsedJson) : null],
    );
    await client.query('COMMIT');
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

export async function markFileStatus(fileId: number, status: string, error?: string) {
  await pool.query(
    `UPDATE uploaded_files SET status = $2, error = $3 WHERE id = $1`,
    [fileId, status, error ?? null],
  );
}

export async function listRecords(limit = 100) {
  const { rows } = await pool.query(
    `SELECT f.id, f.filename, f.mime_type, f.size_bytes, f.status, f.error, f.created_at,
            (SELECT COUNT(*) FROM normalized_records n WHERE n.file_id = f.id) AS record_count,
            (SELECT COUNT(*) FROM quarantined_records q WHERE q.file_id = f.id) AS quarantined_count
     FROM uploaded_files f
     ORDER BY f.created_at DESC
     LIMIT $1`,
    [limit],
  );
  return rows;
}

export async function saveQuarantinedRows(fileId: number, items: QuarantineItem[]) {
  const CHUNK = 500;
  for (let start = 0; start < items.length; start += CHUNK) {
    const chunk = items.slice(start, start + CHUNK);
    const values: unknown[] = [];
    const tuples = chunk.map((item, j) => {
      const base = j * 4 + 1;
      values.push(fileId, item.rowNumber ?? start + j + 1, JSON.stringify(item.row), JSON.stringify(item.issues));
      return `($${base},$${base + 1},$${base + 2},$${base + 3})`;
    });
    await pool.query(
      `INSERT INTO quarantined_records (file_id, row_number, data, reasons) VALUES ${tuples.join(',')}`,
      values,
    );
  }
}

export async function saveRecordEmbeddings(fileId: number, embeddings: number[][]) {
  const CHUNK = 500;
  for (let start = 0; start < embeddings.length; start += CHUNK) {
    const chunk = embeddings.slice(start, start + CHUNK);
    const values: unknown[] = [];
    const tuples = chunk.map((embedding, j) => {
      const base = j * 3 + 1;
      values.push(fileId, start + j + 1, toVector(embedding));
      return `($${base},$${base + 1},$${base + 2}::vector)`;
    });
    await pool.query(
      `INSERT INTO record_embeddings (file_id, row_number, embedding) VALUES ${tuples.join(',')}`,
      values,
    );
  }
}

/** Uses ORDER BY <=> LIMIT 1 so PostgreSQL utilizes the HNSW cosine index. */
export async function nearDuplicateExists(embedding: number[], threshold: number): Promise<boolean> {
  const { rows } = await pool.query(
    `SELECT 1 - (embedding <=> $1::vector) AS similarity
     FROM record_embeddings
     ORDER BY embedding <=> $1::vector
     LIMIT 1`,
    [toVector(embedding)],
  );
  return rows.length > 0 && Number(rows[0].similarity) >= threshold;
}

export async function getPreviewRows(fileId: number, limit = 500) {
  const { rows } = await pool.query(
    `SELECT * FROM (
       (
         SELECT 'record' AS kind, row_number, data, NULL::jsonb AS reasons
         FROM normalized_records
         WHERE file_id = $1
         ORDER BY row_number
         LIMIT $2
       )
       UNION ALL
       (
         SELECT 'quarantined' AS kind, row_number, data, reasons
         FROM quarantined_records
         WHERE file_id = $1
         ORDER BY row_number
         LIMIT $2
       )
     ) preview
     ORDER BY row_number, kind`,
    [fileId, limit],
  );
  return rows;
}

export type SearchScope = 'all' | 'records' | 'documents';

/**
 * Cosine-similarity search across normalized_records and full-file document_chunks
 * (with fallback to document_text for legacy files uploaded before chunking).
 */
export async function searchSimilar(
  embedding: number[],
  limit: number,
  scope: SearchScope,
  fileIds?: number[],
) {
  const vector = toVector(embedding);
  const filtered = Boolean(fileIds && fileIds.length > 0);
  const params: unknown[] = filtered ? [vector, limit, fileIds] : [vector, limit];
  const fileFilter = filtered ? 'AND file_id = ANY($3)' : '';

  const branches: string[] = [];
  if (scope === 'all' || scope === 'records') {
    branches.push(`(
      SELECT 'record' AS kind, n.id, n.file_id, n.data AS payload,
             1 - (n.embedding <=> $1::vector) AS similarity
      FROM normalized_records n
      WHERE n.embedding IS NOT NULL ${fileFilter}
      ORDER BY n.embedding <=> $1::vector
      LIMIT $2
    )`);
  }
  if (scope === 'all' || scope === 'documents') {
    // Search every chunk across the entire document (not just the first 1,500 chars).
    branches.push(`(
      SELECT 'document' AS kind, c.id, c.file_id,
             jsonb_build_object(
               'content', c.content,
               'chunkIndex', c.chunk_index,
               'pageNumber', c.page_number
             ) AS payload,
             1 - (c.embedding <=> $1::vector) AS similarity
      FROM document_chunks c
      WHERE c.embedding IS NOT NULL ${fileFilter}
      ORDER BY c.embedding <=> $1::vector
      LIMIT $2
    )`);
    // Fallback for older documents uploaded before document_chunks existed.
    branches.push(`(
      SELECT 'document' AS kind, d.file_id AS id, d.file_id,
             jsonb_build_object('content', left(d.content, 4000)) AS payload,
             1 - (d.embedding <=> $1::vector) AS similarity
      FROM document_text d
      WHERE d.embedding IS NOT NULL
        AND NOT EXISTS (SELECT 1 FROM document_chunks c WHERE c.file_id = d.file_id)
        ${fileFilter}
      ORDER BY d.embedding <=> $1::vector
      LIMIT $2
    )`);
  }

  const sql = branches.length === 1
    ? branches[0].slice(1, -1)
    : `SELECT * FROM (${branches.join(' UNION ALL ')}) combined ORDER BY similarity DESC LIMIT $2`;

  const { rows } = await pool.query(sql, params);
  return rows;
}

export interface DbSearchHit {
  kind: 'record' | 'document' | 'quarantined';
  id: string;
  fileId: number;
  filename: string;
  fileStatus: string;
  rowNumber?: number | null;
  pageNumber?: number | null;
  chunkIndex?: number | null;
  matchType: 'exact' | 'semantic' | 'hybrid';
  similarity?: number;
  payload: Record<string, unknown>;
  reasons?: Array<{ field: string; message: string }> | null;
}

export interface DbSearchParams {
  query: string;
  mode: 'hybrid' | 'keyword' | 'semantic';
  scope: 'all' | 'records' | 'documents' | 'quarantined';
  fileId?: number;
  field?: string;
  limit: number;
  embedding?: number[];
}

function buildSnippet(content: string, query: string, maxLen = 700): string {
  if (content.length <= maxLen) return content;
  const q = query.trim().toLowerCase();
  if (!q) return `${content.slice(0, maxLen)}…`;
  const lower = content.toLowerCase();
  let idx = lower.indexOf(q);
  if (idx === -1) {
    // Try first meaningful token
    const token = q.split(/\s+/).find((t) => t.length >= 2);
    if (token) idx = lower.indexOf(token);
  }
  if (idx === -1) return `${content.slice(0, maxLen)}…`;
  const start = Math.max(0, idx - Math.floor(maxLen / 3));
  const end = Math.min(content.length, start + maxLen);
  return `${start > 0 ? '…' : ''}${content.slice(start, end)}${end < content.length ? '…' : ''}`;
}

/** Returns files, discovered JSONB field names, and table counts for the DB Search Panel filters. */
export async function getDbSearchMeta() {
  const [filesRes, fieldsRes, countsRes] = await Promise.all([
    pool.query(`
      SELECT f.id, f.filename, f.mime_type, f.status, f.size_bytes, f.created_at,
             (SELECT COUNT(*) FROM normalized_records n WHERE n.file_id = f.id) AS record_count,
             (SELECT COUNT(*) FROM quarantined_records q WHERE q.file_id = f.id) AS quarantined_count,
             (SELECT COUNT(*) FROM document_chunks c WHERE c.file_id = f.id) AS chunk_count
      FROM uploaded_files f
      ORDER BY f.created_at DESC
      LIMIT 100
    `),
    pool.query(`
      SELECT key, COUNT(*) AS freq
      FROM (
        SELECT jsonb_object_keys(data) AS key
        FROM normalized_records
        LIMIT 2000
      ) keys
      GROUP BY key
      ORDER BY freq DESC, key ASC
      LIMIT 60
    `),
    pool.query(`
      SELECT
        (SELECT COUNT(*) FROM uploaded_files) AS uploaded_files,
        (SELECT COUNT(*) FROM normalized_records) AS normalized_records,
        (SELECT COUNT(*) FROM document_text) AS document_texts,
        (SELECT COUNT(*) FROM document_chunks) AS document_chunks,
        (SELECT COUNT(*) FROM quarantined_records) AS quarantined_rows
    `),
  ]);

  const c = countsRes.rows[0];
  return {
    files: filesRes.rows.map((r) => ({
      id: Number(r.id),
      filename: String(r.filename),
      mimeType: String(r.mime_type),
      status: String(r.status),
      sizeBytes: Number(r.size_bytes),
      recordCount: Number(r.record_count),
      quarantinedCount: Number(r.quarantined_count),
      chunkCount: Number(r.chunk_count),
    })),
    fields: fieldsRes.rows.map((r) => ({
      name: String(r.key),
      count: Number(r.freq),
    })),
    counts: {
      uploadedFiles: Number(c.uploaded_files),
      normalizedRecords: Number(c.normalized_records),
      documentTexts: Number(c.document_texts),
      documentChunks: Number(c.document_chunks),
      quarantinedRows: Number(c.quarantined_rows),
    },
  };
}

/**
 * Full database digger supporting exact/keyword SQL search, pgvector HNSW semantic search,
 * or merged hybrid search across normalized_records, document_chunks/document_text, and quarantined_records.
 */
export async function digDatabase(params: DbSearchParams): Promise<DbSearchHit[]> {
  const q = params.query.trim();
  const likePattern = q ? `%${q.replace(/[%_\\]/g, '\\$&')}%` : null;
  const field = params.field?.trim() || null;
  const fileId = params.fileId ?? null;
  const limit = Math.min(100, Math.max(1, Math.trunc(params.limit)));

  const hitMap = new Map<string, DbSearchHit>();

  const upsertHit = (hit: DbSearchHit) => {
    const key = `${hit.kind}:${hit.id}`;
    const existing = hitMap.get(key);
    if (!existing) {
      hitMap.set(key, hit);
      return;
    }
    const mergedType: DbSearchHit['matchType'] =
      existing.matchType !== hit.matchType ? 'hybrid' : existing.matchType;
    hitMap.set(key, {
      ...existing,
      matchType: mergedType,
      similarity: Math.max(existing.similarity ?? 0, hit.similarity ?? 0) || existing.similarity || hit.similarity,
    });
  };

  // 1. Keyword / Exact SQL search (also powers empty-query browsing by file/field/scope)
  if (params.mode === 'keyword' || params.mode === 'hybrid' || !q) {
    const tasks: Promise<void>[] = [];

    if (params.scope === 'all' || params.scope === 'records') {
      tasks.push(
        (async () => {
          const conds: string[] = [];
          const vals: unknown[] = [];
          let idx = 1;
          if (fileId !== null) {
            conds.push(`n.file_id = $${idx++}`);
            vals.push(fileId);
          }
          if (field) {
            conds.push(`n.data ? $${idx}`);
            if (likePattern) {
              conds.push(`COALESCE(n.data ->> $${idx}, '') ILIKE $${idx + 1} ESCAPE '\\'`);
              vals.push(field, likePattern);
              idx += 2;
            } else {
              vals.push(field);
              idx += 1;
            }
          } else if (likePattern) {
            conds.push(`(n.data::text ILIKE $${idx} ESCAPE '\\' OR f.filename ILIKE $${idx} ESCAPE '\\')`);
            vals.push(likePattern);
            idx += 1;
          }
          vals.push(limit);
          const where = conds.length > 0 ? `WHERE ${conds.join(' AND ')}` : '';
          const { rows } = await pool.query(
            `SELECT n.id, n.file_id, n.row_number, n.data, f.filename, f.status
             FROM normalized_records n
             JOIN uploaded_files f ON f.id = n.file_id
             ${where}
             ORDER BY n.file_id DESC, n.row_number ASC
             LIMIT $${idx}`,
            vals,
          );
          for (const r of rows) {
            upsertHit({
              kind: 'record',
              id: String(r.id),
              fileId: Number(r.file_id),
              filename: String(r.filename),
              fileStatus: String(r.status),
              rowNumber: r.row_number !== null ? Number(r.row_number) : null,
              matchType: 'exact',
              payload: r.data as Record<string, unknown>,
            });
          }
        })(),
      );
    }

    if ((params.scope === 'all' || params.scope === 'documents') && !field) {
      tasks.push(
        (async () => {
          const conds: string[] = [];
          const vals: unknown[] = [];
          let idx = 1;
          if (fileId !== null) {
            conds.push(`c.file_id = $${idx++}`);
            vals.push(fileId);
          }
          if (likePattern) {
            conds.push(`(c.content ILIKE $${idx} ESCAPE '\\' OR f.filename ILIKE $${idx} ESCAPE '\\')`);
            vals.push(likePattern);
            idx += 1;
          }
          vals.push(limit);
          const where = conds.length > 0 ? `WHERE ${conds.join(' AND ')}` : '';
          const { rows: chunkRows } = await pool.query(
            `SELECT c.id, c.file_id, c.chunk_index, c.page_number, c.content, f.filename, f.status
             FROM document_chunks c
             JOIN uploaded_files f ON f.id = c.file_id
             ${where}
             ORDER BY c.file_id DESC, c.chunk_index ASC
             LIMIT $${idx}`,
            vals,
          );
          for (const r of chunkRows) {
            const fullContent = String(r.content);
            upsertHit({
              kind: 'document',
              id: `chunk-${r.id}`,
              fileId: Number(r.file_id),
              filename: String(r.filename),
              fileStatus: String(r.status),
              pageNumber: r.page_number !== null ? Number(r.page_number) : null,
              chunkIndex: Number(r.chunk_index),
              matchType: 'exact',
              payload: {
                snippet: buildSnippet(fullContent, q),
                content: fullContent,
                pageNumber: r.page_number !== null ? Number(r.page_number) : null,
                chunkIndex: Number(r.chunk_index),
              },
            });
          }

          // Fallback for legacy unchunked documents in document_text
          const dConds: string[] = [`NOT EXISTS (SELECT 1 FROM document_chunks c WHERE c.file_id = d.file_id)`];
          const dVals: unknown[] = [];
          let dIdx = 1;
          if (fileId !== null) {
            dConds.push(`d.file_id = $${dIdx++}`);
            dVals.push(fileId);
          }
          if (likePattern) {
            dConds.push(`(d.content ILIKE $${dIdx} ESCAPE '\\' OR f.filename ILIKE $${dIdx} ESCAPE '\\')`);
            dVals.push(likePattern);
            dIdx += 1;
          }
          dVals.push(limit);
          const { rows: docRows } = await pool.query(
            `SELECT d.file_id, d.page_count, d.content, f.filename, f.status
             FROM document_text d
             JOIN uploaded_files f ON f.id = d.file_id
             WHERE ${dConds.join(' AND ')}
             ORDER BY d.file_id DESC
             LIMIT $${dIdx}`,
            dVals,
          );
          for (const r of docRows) {
            const fullContent = String(r.content);
            upsertHit({
              kind: 'document',
              id: `doc-${r.file_id}`,
              fileId: Number(r.file_id),
              filename: String(r.filename),
              fileStatus: String(r.status),
              pageNumber: r.page_count !== null ? Number(r.page_count) : null,
              matchType: 'exact',
              payload: {
                snippet: buildSnippet(fullContent, q),
                content: fullContent,
                totalChars: fullContent.length,
                pageCount: r.page_count !== null ? Number(r.page_count) : null,
              },
            });
          }
        })(),
      );
    }

    if (params.scope === 'all' || params.scope === 'quarantined') {
      tasks.push(
        (async () => {
          const conds: string[] = [];
          const vals: unknown[] = [];
          let idx = 1;
          if (fileId !== null) {
            conds.push(`q.file_id = $${idx++}`);
            vals.push(fileId);
          }
          if (field) {
            conds.push(`q.data ? $${idx}`);
            if (likePattern) {
              conds.push(`COALESCE(q.data ->> $${idx}, '') ILIKE $${idx + 1} ESCAPE '\\'`);
              vals.push(field, likePattern);
              idx += 2;
            } else {
              vals.push(field);
              idx += 1;
            }
          } else if (likePattern) {
            conds.push(`(q.data::text ILIKE $${idx} ESCAPE '\\' OR q.reasons::text ILIKE $${idx} ESCAPE '\\' OR f.filename ILIKE $${idx} ESCAPE '\\')`);
            vals.push(likePattern);
            idx += 1;
          }
          vals.push(limit);
          const where = conds.length > 0 ? `WHERE ${conds.join(' AND ')}` : '';
          const { rows } = await pool.query(
            `SELECT q.id, q.file_id, q.row_number, q.data, q.reasons, f.filename, f.status
             FROM quarantined_records q
             JOIN uploaded_files f ON f.id = q.file_id
             ${where}
             ORDER BY q.file_id DESC, q.row_number ASC
             LIMIT $${idx}`,
            vals,
          );
          for (const r of rows) {
            upsertHit({
              kind: 'quarantined',
              id: String(r.id),
              fileId: Number(r.file_id),
              filename: String(r.filename),
              fileStatus: String(r.status),
              rowNumber: r.row_number !== null ? Number(r.row_number) : null,
              matchType: 'exact',
              payload: r.data as Record<string, unknown>,
              reasons: r.reasons as Array<{ field: string; message: string }>,
            });
          }
        })(),
      );
    }

    await Promise.all(tasks);
  }

  // 2. Semantic HNSW search (when query + embedding available and scope isn't quarantined-only)
  if (
    (params.mode === 'semantic' || params.mode === 'hybrid') &&
    params.embedding &&
    params.embedding.length > 0 &&
    params.scope !== 'quarantined' &&
    !field
  ) {
    const vec = toVector(params.embedding);
    const semTasks: Promise<void>[] = [];

    if (params.scope === 'all' || params.scope === 'records') {
      semTasks.push(
        (async () => {
          const vals: unknown[] = fileId !== null ? [vec, limit, fileId] : [vec, limit];
          const fCond = fileId !== null ? 'AND n.file_id = $3' : '';
          const { rows } = await pool.query(
            `SELECT n.id, n.file_id, n.row_number, n.data, f.filename, f.status,
                    1 - (n.embedding <=> $1::vector) AS similarity
             FROM normalized_records n
             JOIN uploaded_files f ON f.id = n.file_id
             WHERE n.embedding IS NOT NULL ${fCond}
             ORDER BY n.embedding <=> $1::vector
             LIMIT $2`,
            vals,
          );
          for (const r of rows) {
            const sim = Number(r.similarity);
            if (params.mode === 'hybrid' && sim < 0.45) continue;
            upsertHit({
              kind: 'record',
              id: String(r.id),
              fileId: Number(r.file_id),
              filename: String(r.filename),
              fileStatus: String(r.status),
              rowNumber: r.row_number !== null ? Number(r.row_number) : null,
              matchType: 'semantic',
              similarity: sim,
              payload: r.data as Record<string, unknown>,
            });
          }
        })(),
      );
    }

    if (params.scope === 'all' || params.scope === 'documents') {
      semTasks.push(
        (async () => {
          const vals: unknown[] = fileId !== null ? [vec, limit, fileId] : [vec, limit];
          const fCond = fileId !== null ? 'AND c.file_id = $3' : '';
          const { rows: chunkRows } = await pool.query(
            `SELECT c.id, c.file_id, c.chunk_index, c.page_number, c.content, f.filename, f.status,
                    1 - (c.embedding <=> $1::vector) AS similarity
             FROM document_chunks c
             JOIN uploaded_files f ON f.id = c.file_id
             WHERE c.embedding IS NOT NULL ${fCond}
             ORDER BY c.embedding <=> $1::vector
             LIMIT $2`,
            vals,
          );
          for (const r of chunkRows) {
            const sim = Number(r.similarity);
            if (params.mode === 'hybrid' && sim < 0.45) continue;
            const fullContent = String(r.content);
            upsertHit({
              kind: 'document',
              id: `chunk-${r.id}`,
              fileId: Number(r.file_id),
              filename: String(r.filename),
              fileStatus: String(r.status),
              pageNumber: r.page_number !== null ? Number(r.page_number) : null,
              chunkIndex: Number(r.chunk_index),
              matchType: 'semantic',
              similarity: sim,
              payload: {
                snippet: buildSnippet(fullContent, q),
                content: fullContent,
                pageNumber: r.page_number !== null ? Number(r.page_number) : null,
                chunkIndex: Number(r.chunk_index),
              },
            });
          }

          const dCond = fileId !== null ? 'AND d.file_id = $3' : '';
          const { rows: docRows } = await pool.query(
            `SELECT d.file_id, d.page_count, d.content, f.filename, f.status,
                    1 - (d.embedding <=> $1::vector) AS similarity
             FROM document_text d
             JOIN uploaded_files f ON f.id = d.file_id
             WHERE d.embedding IS NOT NULL
               AND NOT EXISTS (SELECT 1 FROM document_chunks c WHERE c.file_id = d.file_id)
               ${dCond}
             ORDER BY d.embedding <=> $1::vector
             LIMIT $2`,
            vals,
          );
          for (const r of docRows) {
            const sim = Number(r.similarity);
            if (params.mode === 'hybrid' && sim < 0.45) continue;
            const fullContent = String(r.content);
            upsertHit({
              kind: 'document',
              id: `doc-${r.file_id}`,
              fileId: Number(r.file_id),
              filename: String(r.filename),
              fileStatus: String(r.status),
              pageNumber: r.page_count !== null ? Number(r.page_count) : null,
              matchType: 'semantic',
              similarity: sim,
              payload: {
                snippet: buildSnippet(fullContent, q),
                content: fullContent,
                totalChars: fullContent.length,
                pageCount: r.page_count !== null ? Number(r.page_count) : null,
              },
            });
          }
        })(),
      );
    }

    await Promise.all(semTasks);
  }

  // Rank: hybrid matches first, then exact matches, then semantic by similarity descending.
  const rankScore = (h: DbSearchHit) => {
    if (h.matchType === 'hybrid') return 2 + (h.similarity ?? 0);
    if (h.matchType === 'exact') return 1.5;
    return h.similarity ?? 0;
  };

  return Array.from(hitMap.values())
    .sort((a, b) => rankScore(b) - rankScore(a) || b.fileId - a.fileId)
    .slice(0, limit);
}
