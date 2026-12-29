# File Parser & Normalization App

Full-stack, queue-based application that accepts files, parses them, normalizes the extracted
data, validates it, and persists it to PostgreSQL with pgvector. It also supports preview before
commit, semantic search, LLM extraction, fuzzy dedupe, and question answering.

## Architecture

```
React UI (nginx) ──/api──▶ Fastify API ──▶ Redis / BullMQ queue ──▶ Worker container
                              │                                        │
                              │                          detect → parse → OCR → LLM
                              │                          → normalize → validate → embed
                              ▼                                        ▼
                        uploaded_files                   PostgreSQL + pgvector
                        (status: queued…)                records / document_text /
                                                         record_embeddings / quarantine
```

Docker Compose services: `client` (nginx), `server` (Fastify API), `worker` (BullMQ consumer),
`postgres` (pgvector), `redis`, `ollama`, `ollama-init` (pulls `nomic-embed-text` and
`llama3.2:1b`). Uploaded bytes live in a shared `uploads` volume between API and worker.

## Features

- **Dropzone UI** with status tabs (All / Queued / Processing / Completed / Failed), polling while
  jobs are active, and a row-preview dialog for both stored and quarantined rows.
- **Async processing**: `POST /api/upload` only writes the file and enqueues a job (HTTP 202).
  Parsing/normalization happens in the worker container.
- **Preview**: `POST /api/preview` runs the full pipeline without writing to the database and
  returns headers, sample rows, dropped count and quarantined rows.
- **Type detection** by magic bytes first, then MIME type and extension.
- **Parsers**: CSV/TSV (`csv-parse`), Excel/ODS (SheetJS 0.20+), JSON (Zod shape check), digital PDF
  (`pdfjs-dist`), DOCX (`mammoth`), images (OCR), plain text.
- **Pluggable OCR tier**: local Tesseract + poppler by default, optional OCRia-nano models
  (`OcrProvider` interface allows a hosted provider to be registered later — local first, hosted fallback).
- **Schema-guided extraction**: small local LLM (Ollama) converts document text to JSON, validated
  with Zod 4; falls back to storing raw text when extraction fails.
- **Normalization**: header snake_casing, field coercion (number/date/email/boolean/phone with
  rules inferred from headers), empty-row removal, exact dedupe.
- **Validation + quarantine**: invalid rows go to `quarantined_records` with reasons instead of
  being silently dropped.
- **Fuzzy dedupe**: 768-dim Ollama embeddings compared against earlier rows in the batch and against
  `record_embeddings` in PostgreSQL (HNSW index, cosine threshold `FUZZY_DEDUPE_THRESHOLD`).
- **Search + RAG**: `POST /api/search` and `POST /api/ask`.

## Run

```bash
docker compose up -d --build
```

Open **http://localhost:5173**. Only port 5173 (UI) and 127.0.0.1:11434 (Ollama) are published.

```bash
docker compose logs -f worker
docker compose ps
docker compose down        # keep data
docker compose down -v     # delete database, Redis/model/upload volumes
```

### Local development (without Compose for the app services)

```bash
# infrastructure
docker compose up -d postgres redis ollama
docker compose exec ollama ollama pull nomic-embed-text
docker compose exec ollama ollama pull llama3.2:1b

cd server && npm install && npm run dev       # API: http://localhost:3001
# in another terminal
cd server && npx tsx src/worker.ts            # worker
# in another terminal
cd client && npm install && npm run dev       # UI: http://localhost:5173
```

Migrations in `server/migrations/*.sql` run automatically on both API and worker startup.

## API

| Method | Path | Purpose |
| --- | --- | --- |
| `POST` | `/api/upload` | Multipart field `file`; returns `202 { fileId, status: 'queued', detected }` |
| `POST` | `/api/preview` | Multipart field `file`; returns parse/normalize/validation preview, no DB writes |
| `GET` | `/api/records` | Upload list with statuses and record counts |
| `GET` | `/api/records/:id/rows` | Stored rows + quarantined rows for one upload |
| `POST` | `/api/search` | `{ query, limit, scope }` — scope: `all`, `records`, `documents` |
| `POST` | `/api/ask` | `{ question, fileIds?, limit }` — RAG over uploaded content |
| `GET` | `/api/health` | Liveness + database + Ollama status |
| `GET` | `/api/admin/queue/stats` | BullMQ queue counts (waiting, active, completed, failed, delayed, paused) |
| `GET` | `/api/admin/queue/jobs` | Recent BullMQ jobs and progress |
| `GET` | `/api/admin/workers` | Active worker metrics (concurrency, processed, failed) |
| `GET` | `/api/admin/pipeline/stages` | Aggregated recent pipeline stages (shared via Redis) |
| `GET` | `/api/admin/pipeline/timeline` | Chronological stage events across API & worker |
| `GET` | `/api/admin/db/stats` | Table row counts and total upload size |
| `GET` | `/api/admin/logs` | Recent server & worker log lines |

## Configuration

`server/.env` / Compose environment:

| Variable | Default | Purpose |
| --- | --- | --- |
| `DATABASE_URL` | `postgres://postgres:postgres@localhost:5432/fileparser` | PostgreSQL |
| `REDIS_URL` | `redis://localhost:6379` | BullMQ connection |
| `PORT`, `HOST` | `3001`, `::` | API listen address (`::` dual-stack with IPv4 fallback) |
| `MAX_FILE_SIZE_MB` | `25` | Multipart limit |
| `UPLOAD_DIR` | `./uploads` | Shared file bytes between API and worker |
| `OLLAMA_BASE_URL` | `http://localhost:11434` | Local Ollama |
| `OLLAMA_CHAT_MODEL` | `llama3.2:1b` | Chat/extraction model |
| `OLLAMA_EMBED_MODEL` | `nomic-embed-text` | 768-dim embedding model |
| `EMBEDDING_DIM` | `768` | Must match the pgvector columns |
| `OCR_ENABLED`, `OCR_LANG`, `OCR_DPI`, `OCR_PDF_MIN_CHARS`, `OCR_TIMEOUT_MS` | `true`, `eng`, `200`, `80`, `120000` | OCR tier |
| `FUZZY_DEDUPE_THRESHOLD` | `0.95` | Cosine similarity cutoff for near-duplicates |
| `LLM_EXTRACT_ENABLED`, `EXTRACT_MAX_CHARS` | `true`, `6000` | Schema-guided extraction |
| `WORKER_CONCURRENCY` | `2` | Parallel jobs per worker |
| `CSV_MAX_RECORD_SIZE` | `100000` | Max CSV record size (bytes) |
| `CSV_ENCODING` | `utf8` | CSV input encoding |
| `DOCX_TIMEOUT_MS` | `30000` | DOCX parse timeout (ms) |
| `OCR_BACKEND` | `tesseract` | OCR provider: `tesseract` \| `liteparse` \| `ocria-nano` |
| `LITEPARSE_POOL_SIZE` | `4` | LiteParse worker pool size |
| `LITEPARSE_PARSE_TIMEOUT_MS` | `15000` | LiteParse parse timeout (ms) |
| `LITEPARSE_MODEL_DIR` | `./.cache/liteparse` | Model cache directory (`/app/.cache/liteparse` in Docker) |
| `OCR_OUTPUT_FORMAT` | `markdown` | LiteParse output: `markdown` \| `text` \| `json` |
| `ADMIN_TOKEN` | *(unset)* | Optional bearer / `x-admin-token` secret protecting `/api/admin/*` |

`npm run check-env` (from `server/`) verifies toolchain, env vars, dependencies, migrations,
ports, Redis and PostgreSQL reachability.

## Notes

- Statuses: `queued → processing → normalized | parsed | failed`.
- Embeddings are best-effort: if Ollama is unavailable, uploads still persist without vectors.
- Digital PDFs are parsed with `pdfjs-dist` (per-page text counts); sparse pages fall back to OCR.
- Legacy binary `.doc` files are not supported (OOXML `.docx` only).
- `BIGSERIAL`/`COUNT` values come back as strings from `node-postgres`.
