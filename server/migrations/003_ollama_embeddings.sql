-- Embeddings now come from Ollama's nomic-embed-text (768 dims) instead of the
-- 384-dim Transformers.js model. Old vectors have a different dimension and are
-- incompatible, so drop them; they are regenerated when files are re-uploaded.
--
-- This file runs on EVERY server start, so the type change is guarded: once the
-- columns are vector(768) nothing is touched (no data loss on restarts).
DO $$
DECLARE
  col record;
BEGIN
  FOR col IN
    SELECT c.relname AS table_name, a.attname AS column_name
    FROM pg_attribute a
    JOIN pg_class c ON c.oid = a.attrelid
    JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = current_schema()
      AND c.relname IN ('normalized_records', 'document_text')
      AND a.attname = 'embedding'
      AND a.atttypid = 'vector'::regtype
      AND format_type(a.atttypid, a.atttypmod) <> 'vector(768)'
  LOOP
    EXECUTE format(
      'ALTER TABLE %I ALTER COLUMN %I TYPE vector(768) USING NULL',
      col.table_name, col.column_name
    );
  END LOOP;
END $$;
