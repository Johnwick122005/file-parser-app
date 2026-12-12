import { readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import pg from 'pg';
import { toVector } from './ai/embeddings.js';

export const pool = new pg.Pool({
  connectionString: process.env.DATABASE_URL,
  connectionTimeoutMillis: Number(process.env.DB_CONNECTION_TIMEOUT_MS ?? 5000),
  query_timeout: Number(process.env.DB_QUERY_TIMEOUT_MS ?? 120_000),
});

/** Applies every migrations/*.sql file on startup (idempotent). */
export async function runMigrations(): Promise<string[]> {
  const dir = path.join(process.cwd(), 'migrations');
  const files = readdirSync(dir).filter((f) => f.endsWith('.sql')).sort();
  for (const file of files) {
    await pool.query(readFileSync(path.join(dir, file), 'utf8'));
  }
  return files;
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

export async function saveNormalizedRows(
  fileId: number,
  rows: Record<string, unknown>[],
  embeddings: number[][] = [],
) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    // Batch inserts: a 25 MB CSV can contain tens of thousands of rows.
    const CHUNK = 100;
    for (let start = 0; start < rows.length; start += CHUNK) {
      const chunk = rows.slice(start, start + CHUNK);
      const values: unknown[] = [];
      const tuples = chunk.map((row, j) => {
        const base = j * 4 + 1;
        values.push(
          fileId,
          start + j + 1,
          JSON.stringify(row),
          embeddings[start + j] ? toVector(embeddings[start + j]) : null,
        );
        return `($${base},$${base + 1},$${base + 2},$${base + 3}::vector)`;
      });
      await client.query(
        `INSERT INTO normalized_records (file_id, row_number, data, embedding) VALUES ${tuples.join(',')}`,
        values,
      );
    }
    await client.query(`UPDATE uploaded_files SET status = 'normalized' WHERE id = $1`, [fileId]);
    await client.query('COMMIT');
  } catch (err) {
    await client.query('ROLLBACK');
    await client.query(
      `UPDATE uploaded_files SET status = 'failed', error = $2 WHERE id = $1`,
      [fileId, String(err)],
    );
    throw err;
  } finally {
    client.release();
  }
}

export async function saveDocumentText(
  fileId: number,
  content: string,
  pageCount: number | null,
  embedding?: number[],
) {
  await pool.query(
    `INSERT INTO document_text (file_id, content, page_count, embedding) VALUES ($1, $2, $3, $4::vector)
     ON CONFLICT (file_id) DO UPDATE
       SET content = EXCLUDED.content,
           page_count = EXCLUDED.page_count,
           embedding = EXCLUDED.embedding`,
    [fileId, content, pageCount, embedding ? toVector(embedding) : null],
  );
}

export async function markFileStatus(fileId: number, status: string, error?: string) {
  await pool.query(
    `UPDATE uploaded_files SET status = $2, error = $3 WHERE id = $1`,
    [fileId, status, error ?? null],
  );
}

export async function listRecords(limit = 100) {
  const { rows } = await pool.query(
    `SELECT f.id, f.filename, f.mime_type, f.status, f.error, f.created_at,
            COUNT(n.id) AS record_count
     FROM uploaded_files f
     LEFT JOIN normalized_records n ON n.file_id = f.id
     GROUP BY f.id ORDER BY f.created_at DESC LIMIT $1`,
    [limit],
  );
  return rows;
}

export interface QuarantineItem {
  row: Record<string, unknown>;
  issues: { field: string; message: string }[];
}

export async function saveQuarantinedRows(fileId: number, items: QuarantineItem[]) {
  const CHUNK = 100;
  for (let start = 0; start < items.length; start += CHUNK) {
    const chunk = items.slice(start, start + CHUNK);
    const values: unknown[] = [];
    const tuples = chunk.map((item, j) => {
      const base = j * 4 + 1;
      values.push(fileId, start + j + 1, JSON.stringify(item.row), JSON.stringify(item.issues));
      return `($${base},$${base + 1},$${base + 2},$${base + 3})`;
    });
    await pool.query(
      `INSERT INTO quarantined_records (file_id, row_number, data, reasons) VALUES ${tuples.join(',')}`,
      values,
    );
  }
}

export async function saveRecordEmbeddings(fileId: number, embeddings: number[][]) {
  const CHUNK = 100;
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

export async function nearDuplicateExists(embedding: number[], threshold: number) {
  const { rows } = await pool.query(
    `SELECT 1 FROM record_embeddings
     WHERE 1 - (embedding <=> $1::vector) >= $2 LIMIT 1`,
    [toVector(embedding), threshold],
  );
  return rows.length > 0;
}

export async function getPreviewRows(fileId: number, limit = 50) {
  const { rows } = await pool.query(
    `SELECT 'record' AS kind, row_number, data, NULL::jsonb AS reasons
       FROM normalized_records WHERE file_id = $1
     UNION ALL
     SELECT 'quarantined' AS kind, row_number, data, reasons
       FROM quarantined_records WHERE file_id = $1
     ORDER BY row_number LIMIT $2`,
    [fileId, limit],
  );
  return rows;
}

export type SearchScope = 'all' | 'records' | 'documents';

/** Cosine-similarity search across both normalized rows and document text. */
export async function searchSimilar(
  embedding: number[],
  limit: number,
  scope: SearchScope,
) {
  const vector = toVector(embedding);
  const { rows } = await pool.query(
    `SELECT 'record' AS kind, n.id, n.file_id, n.data AS payload,
            1 - (n.embedding <=> $1::vector) AS similarity
     FROM normalized_records n
     WHERE n.embedding IS NOT NULL AND $3 IN ('all', 'records')
     UNION ALL
     SELECT 'document' AS kind, d.file_id AS id, d.file_id,
            jsonb_build_object('content', left(d.content, 1200)) AS payload,
            1 - (d.embedding <=> $1::vector) AS similarity
     FROM document_text d
     WHERE d.embedding IS NOT NULL AND $3 IN ('all', 'documents')
     ORDER BY similarity DESC LIMIT $2`,
    [vector, limit, scope],
  );
  return rows;
}
