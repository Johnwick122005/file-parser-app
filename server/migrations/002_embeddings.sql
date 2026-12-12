-- Vector search support. The pgvector/pgvector image ships this extension.
CREATE EXTENSION IF NOT EXISTS vector;

ALTER TABLE normalized_records ADD COLUMN IF NOT EXISTS embedding vector(384);
ALTER TABLE document_text ADD COLUMN IF NOT EXISTS embedding vector(384);

CREATE INDEX IF NOT EXISTS idx_normalized_records_embedding
  ON normalized_records USING hnsw (embedding vector_cosine_ops);
CREATE INDEX IF NOT EXISTS idx_document_text_embedding
  ON document_text USING hnsw (embedding vector_cosine_ops);
