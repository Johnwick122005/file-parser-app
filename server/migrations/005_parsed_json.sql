-- Stores a structured JSON snapshot of the raw parser output + normalization summary
-- so the Pipeline Explorer and /api/records/:id/json can display readable before/after outputs.
ALTER TABLE uploaded_files ADD COLUMN IF NOT EXISTS parsed_json JSONB;
