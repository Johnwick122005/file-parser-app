CREATE TABLE IF NOT EXISTS uploaded_files (
    id          BIGSERIAL PRIMARY KEY,
    filename    TEXT NOT NULL,
    mime_type   TEXT NOT NULL,
    size_bytes  BIGINT NOT NULL,
    status      TEXT NOT NULL DEFAULT 'pending',  -- pending | parsed | normalized | failed
    error       TEXT,
    created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- Normalized destination table: every row parsed out of a file.
-- Adjust the JSONB to a typed table once your schema is stable.
CREATE TABLE IF NOT EXISTS normalized_records (
    id          BIGSERIAL PRIMARY KEY,
    file_id     BIGINT NOT NULL REFERENCES uploaded_files(id) ON DELETE CASCADE,
    row_number  INT,
    data        JSONB NOT NULL,
    created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_normalized_records_file ON normalized_records(file_id);
CREATE INDEX IF NOT EXISTS idx_normalized_records_data ON normalized_records USING GIN (data);

-- A raw-text dump for documents (PDF/DOCX) that aren't record-shaped
CREATE TABLE IF NOT EXISTS document_text (
    file_id     BIGINT PRIMARY KEY REFERENCES uploaded_files(id) ON DELETE CASCADE,
    content     TEXT NOT NULL,
    page_count  INT,
    created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);
