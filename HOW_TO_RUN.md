# How to Run File Parser & Normalizer

This guide covers everything needed to configure, start, restart, verify, and troubleshoot **`file-parser-app`** using either **Docker Compose** (recommended) or **local hot-reload development**.

---

## Quick Start (Unzip & Test in 2 Minutes)

1. Install and start **Docker Desktop** (make sure it is running).
2. Extract the zip and open a terminal inside the `file-parser-app` folder.
3. Start the entire stack:
   ```bash
   docker compose up -d --build
   ```
   *(First run downloads the Ollama models `nomic-embed-text` + `llama3.2:1b` and caches local OCR — usually 2–4 minutes depending on internet speed. Subsequent starts take ~10 seconds.)*
4. Open **http://localhost:5173** in your browser.
5. Drag and drop test files from the included **`samples/`** folder (`messy.csv`, `people.xlsx`, `orders.json`, `dummy.pdf`, `report.docx`, `invoice.png`, `notes.txt`) to test parsing, normalization, quarantine, **Pipeline** view, **DB Search**, and **Ask Your Files (RAG)**.

---

## 1. Prerequisites

### Option A — Docker Compose (Recommended)
- **Docker Desktop** (with Docker Compose v2) running on your machine.
- ~4–6 GB free disk space (for PostgreSQL, Redis, Ollama models `llama3.2:1b` + `nomic-embed-text`, and the pre-cached local `ocria-nano` OCR model).

### Option B — Local Development (without Docker for Node/Vite)
- **Node.js 22+** and `npm`
- **PostgreSQL 16** with the `pgvector` extension
- **Redis 7+**
- **Ollama** running locally with `nomic-embed-text` and `llama3.2:1b` pulled
- Optional system binaries for local OCR/PDF fallback: `tesseract-ocr` and `poppler-utils`

---

## 2. Configure Environment Variables

Create `server/.env` from the template if you haven't already:

```powershell
# PowerShell (from repo root)
Copy-Item server\.env.example server\.env
```

```bash
# macOS / Linux (from repo root)
cp server/.env.example server/.env
```

Open `server/.env` and set your keys/options as needed:

| Variable | Default / Example | Purpose |
| --- | --- | --- |
| `LLAMA_CLOUD_API_KEY` | `llx-...` *(optional)* | Enables **LlamaParse v2 Cloud (`agentic` tier)** as the primary parser for PDF, DOCX, PPTX, and images. If left empty or unreachable, the app automatically falls back to local **`ocria-nano`** OCR. |
| `OCR_BACKEND` | `llamaparse` | Primary OCR/document backend (`llamaparse`, `ocria-nano`, or `tesseract`). |
| `OCR_FALLBACK_BACKEND` | `ocria-nano` | Local fallback backend used automatically if primary OCR fails or is unconfigured. |
| `LLAMAPARSE_TIER` | `agentic` | LlamaParse v2 extraction tier (`agentic`, `cost_effective`, `fast`, `agentic_plus`). |
| `MAX_FILE_SIZE_MB` | `100` | Maximum upload size per file (MB). |
| `WORKER_CONCURRENCY` | `4` | Number of upload jobs the BullMQ worker processes in parallel. |
| `FUZZY_DEDUPE_THRESHOLD` | `0.99` | Cosine similarity cutoff for cross-file record deduplication. |
| `ADMIN_TOKEN` | *(empty)* | Optional bearer/header token to protect `/api/admin/*` routes. |

> **Security note:** Never commit `server/.env` with real API keys to git.

---

## 3. Option 1 (Recommended): Run with Docker Compose

All 6 services (`postgres`, `redis`, `ollama`, `server`, `worker`, `client`) are wired together in `docker-compose.yml`.

### First-Time Build & Start
From the project root (`file-parser-app`):

```powershell
docker compose up -d --build
```

> The first startup automatically pulls `nomic-embed-text` and `llama3.2:1b` into the persistent `ollama` volume and pre-downloads the local `ocria-nano` model into the server image. Subsequent starts take only a few seconds.

### Open the Application
- **Web UI:** http://localhost:5173
- **API Health Check:** http://localhost:5173/api/health
- **Ollama (local host only):** http://127.0.0.1:11434

### Everyday Docker Commands

```powershell
# Check status of all containers
docker compose ps

# Follow live logs (all services, or a specific service)
docker compose logs -f
docker compose logs -f server worker

# Restart all services AND reload any changes in server/.env
docker compose up -d --force-recreate

# Rebuild only the frontend after client/ edits
docker compose up -d --build client

# Rebuild only the backend + worker after server/ edits
docker compose up -d --build server worker

# Stop all containers (keeps database, uploaded data, and Ollama models)
docker compose down
```

### Full Reset (Deletes All Data!)
Only run this if you want to wipe PostgreSQL tables, uploaded files, and downloaded Ollama models:

```powershell
docker compose down -v
docker compose up -d --build
```

---

## 4. Option 2: Local Development Mode (Hot Reload)

Use this when actively editing `server/src` or `client/src` and you want instant reload via `tsx watch` and Vite HMR.

### Step 1: Start Infrastructure Services
Start PostgreSQL (`pgvector`), Redis, and Ollama via Docker:

```powershell
docker compose up -d postgres redis ollama ollama-init
```

*(Ensure `postgres` and `redis` ports are exposed locally if connecting from outside Docker, or point `DATABASE_URL` / `REDIS_URL` in `server/.env` to your local instances.)*

### Step 2: Install Dependencies & Run Migrations

```powershell
# Backend dependencies, env validation, and DB migrations
cd server
npm install
npm run check-env
npm run migrate

# Pre-cache local LiteParse ocria-nano OCR model (one-time)
node -e "import('@llamaindex/liteparse').then(m => m.models.pull('ocria-nano'))"

# Frontend dependencies
cd ../client
npm install
```

### Step 3: Start API, Worker, and Frontend (3 Terminals)

**Terminal 1 — Fastify API Server (`:3001`):**
```powershell
cd server
npm run dev
```

**Terminal 2 — BullMQ Background Worker:**
```powershell
cd server
npm run worker
```

**Terminal 3 — React + Vite Client (`:5173`):**
```powershell
cd client
npm run dev
```

Open http://localhost:5173. Vite proxies `/api/*` requests to `http://localhost:3001`.

### Production Build Checks (Local)

```powershell
# Backend TypeScript build
cd server
npm run build

# Frontend TypeScript check + Vite bundle
cd client
npm run build
```

---

## 5. Verify Everything Is Working

Run this quick health check in PowerShell:

```powershell
Invoke-RestMethod http://localhost:5173/api/health | ConvertTo-Json -Depth 5
```

A healthy response looks like:
- `"ok": true`
- `"database": "up"`
- `"ollama.reachable": true` with `llama3.2:1b` and `nomic-embed-text` listed
- `"ocr.primary": "llamaparse"` (with `"llamaparseConfigured": true` when `LLAMA_CLOUD_API_KEY` is set) and `"ocr.fallback": "ocria-nano"`

### Key UI Tabs
- **All / Queued / Processing / Completed / Failed** — upload files (`CSV`, `TSV`, `XLSX`, `XLS`, `ODS`, `JSON`, `PDF`, `DOCX`, `PPTX`, `TXT`, images up to `100 MB`), preview before upload, and inspect stored rows.
- **DB Search** — run **Hybrid**, **Keyword**, or **Semantic** searches across PostgreSQL records, full-document chunks, and quarantined rows, then jump straight to **Open in Pipeline** or **Preview** for any matched file.
- **Pipeline** — inspect live processing stages (hiding skipped/unused stages) and toggle **Readable View** / **JSON View** for raw parser vs. normalized outputs.
- **Monitor** — track BullMQ queue depth, active workers, PostgreSQL table stats, and live Redis logs.

---

## 6. Troubleshooting

| Issue | Fix |
| --- | --- |
| **`open //./pipe/dockerDesktopLinuxEngine: The system cannot find the file specified`** | Docker Desktop is not running. Start **Docker Desktop**, wait until the engine icon shows running, then run `docker compose up -d`. |
| **Changes in `server/.env` didn't take effect** | `docker compose restart` does **not** reload `env_file`. Run `docker compose up -d --force-recreate` instead. |
| **First startup seems slow** | `ollama-init` is downloading `nomic-embed-text` and `llama3.2:1b` into the `ollama` volume. Watch progress with `docker compose logs -f ollama-init`. |
| **LlamaParse API key missing or quota hit** | The pipeline automatically falls back to local `ocria-nano` OCR (and `pdfjs-dist` / `mammoth` if needed). Check `docker compose logs -f worker` to see which backend handled a file. |
| **Port `5173` or `11434` already in use** | Stop the conflicting local process (such as a local `vite` or local `ollama` instance) or adjust the host port mapping in `docker-compose.yml`. |
