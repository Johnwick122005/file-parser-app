-- Async queue state uses uploaded_files.status (TEXT): queued | processing | ...
-- Fuzzy dedupe vectors live separately from the JSONB rows.
CREATE TABLE IF NOT EXISTS record_embeddings (
    id         BIGSERIAL PRIMARY KEY,
    file_id    BIGINT NOT NULL REFERENCES uploaded_files(id) ON DELETE CASCADE,
    row_number INT,
    embedding  vector(768) NOT NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_record_embeddings_file ON record_embeddings(file_id);
CREATE INDEX IF NOT EXISTS idx_record_embeddings_vector
  ON record_embeddings USING hnsw (embedding vector_cosine_ops);

-- Rows that fail Zod validation are quarantined instead of being silently dropped.
CREATE TABLE IF NOT EXISTS quarantined_records (
    id         BIGSERIAL PRIMARY KEY,
    file_id    BIGINT NOT NULL REFERENCES uploaded_files(id) ON DELETE CASCADE,
    row_number INT,
    data       JSONB NOT NULL,
    reasons    JSONB NOT NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_quarantined_records_file ON quarantined_records(file_id);
