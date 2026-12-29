/**
 * Environment diagnostics for file-parser-app.
 * Run with: npm run check-env   (from the server directory)
 */
import { createRequire } from 'node:module';
import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import net from 'node:net';
import os from 'node:os';
import dotenv from 'dotenv';
import pg from 'pg';

const scriptsDir = path.dirname(fileURLToPath(import.meta.url));
const serverDir = path.dirname(scriptsDir);
const rootDir = path.dirname(serverDir);
const clientDir = path.join(rootDir, 'client');

dotenv.config({ path: path.join(serverDir, '.env') });

const results = [];
const check = (name, ok, detail = '') => results.push({ name, ok, detail });
const info = (name, detail) => results.push({ name, info: true, detail });

function isNumericEnv(val) {
  return typeof val === 'string' && val.trim() !== '' && Number.isFinite(Number(val));
}

function canResolve(requireFrom, pkg) {
  try {
    requireFrom.resolve(pkg);
    return true;
  } catch {
    return false;
  }
}

function commandExists(cmd) {
  try {
    execFileSync(cmd, ['--version'], { stdio: 'ignore', timeout: 3000 });
    return true;
  } catch {
    return false;
  }
}

function tcpReachable(host, port, timeout = 1500) {
  return new Promise((resolve) => {
    const socket = new net.Socket();
    const done = (ok) => {
      socket.destroy();
      resolve(ok);
    };
    socket.setTimeout(timeout);
    socket.once('connect', () => done(true));
    socket.once('timeout', () => done(false));
    socket.once('error', () => done(false));
    socket.connect(port, host);
  });
}

async function pgConnect(url) {
  const client = new pg.Client({ connectionString: url, connectionTimeoutMillis: 2000 });
  try {
    await client.connect();
    await client.end();
    return { ok: true, detail: 'authenticated and connected' };
  } catch (err) {
    try {
      await client.end();
    } catch {
      /* ignore cleanup errors */
    }
    return { ok: false, detail: `${err.code ?? 'ERROR'}: ${err.message}` };
  }
}

function portFree(port) {
  return new Promise((resolve) => {
    const srv = net.createServer();
    srv.once('error', () => resolve(false));
    srv.once('listening', () => srv.close(() => resolve(true)));
    srv.listen(port, '127.0.0.1');
  });
}

// --- Toolchain -----------------------------------------------------------
const major = Number(process.versions.node.split('.')[0]);
check('Node.js >= 20 (Fastify 5 requirement)', major >= 20, `Node ${process.versions.node}`);
info('Host', `${os.type()} ${os.release()} (${os.arch()})`);
info('OCR binaries', `tesseract=${commandExists('tesseract') ? 'found' : 'missing'}, pdftoppm=${commandExists('pdftoppm') ? 'found' : 'missing'}`);

// --- Project files -------------------------------------------------------
if (existsSync(path.join(serverDir, '.env'))) {
  check('server/.env exists', true);
} else if (process.env.NODE_ENV === 'production') {
  info('server/.env', 'not in image; provided by Docker Compose');
} else {
  check('server/.env exists', false);
}
check('SQL migrations exist', ['001_init.sql', '002_embeddings.sql', '003_ollama_embeddings.sql', '004_queue_and_validation.sql', '005_parsed_json.sql', '006_document_chunks.sql']
  .every((f) => existsSync(path.join(serverDir, 'migrations', f))));
check('server build output exists', existsSync(path.join(serverDir, 'dist', 'index.js')));
if (existsSync(path.join(clientDir, 'dist', 'index.html'))) {
  check('client build output exists', true);
} else {
  info('client build output', 'not present here (built in the client image)');
}

// --- Environment variables ----------------------------------------------
const {
  DATABASE_URL,
  REDIS_URL,
  OLLAMA_BASE_URL,
  PORT,
  MAX_FILE_SIZE_MB,
  CSV_MAX_RECORD_SIZE,
  CSV_ENCODING,
  DOCX_TIMEOUT_MS,
  OCR_BACKEND,
  LITEPARSE_POOL_SIZE,
  LITEPARSE_PARSE_TIMEOUT_MS,
  LITEPARSE_MODEL_DIR,
  OCR_OUTPUT_FORMAT,
} = process.env;

check('DATABASE_URL is set', Boolean(DATABASE_URL));
check('REDIS_URL is set', Boolean(REDIS_URL));
check('PORT is a number', isNumericEnv(PORT), String(PORT));
check('MAX_FILE_SIZE_MB is a number', isNumericEnv(MAX_FILE_SIZE_MB), String(MAX_FILE_SIZE_MB));
check('CSV_MAX_RECORD_SIZE is a number', isNumericEnv(CSV_MAX_RECORD_SIZE), String(CSV_MAX_RECORD_SIZE));
check('CSV_ENCODING is set', Boolean(CSV_ENCODING));
check('DOCX_TIMEOUT_MS is a number', isNumericEnv(DOCX_TIMEOUT_MS), String(DOCX_TIMEOUT_MS));
check('OCR_BACKEND is set', Boolean(OCR_BACKEND));
check('LITEPARSE_POOL_SIZE is a number', isNumericEnv(LITEPARSE_POOL_SIZE), String(LITEPARSE_POOL_SIZE));
check('LITEPARSE_PARSE_TIMEOUT_MS is a number', isNumericEnv(LITEPARSE_PARSE_TIMEOUT_MS), String(LITEPARSE_PARSE_TIMEOUT_MS));
check('LITEPARSE_MODEL_DIR is set', Boolean(LITEPARSE_MODEL_DIR));
check('OCR_OUTPUT_FORMAT is set', Boolean(OCR_OUTPUT_FORMAT));

let dbUrl;
if (DATABASE_URL) {
  try {
    dbUrl = new URL(DATABASE_URL);
    info('Database target', `${dbUrl.protocol.replace(':', '')}://${dbUrl.hostname}:${dbUrl.port || 5432}${dbUrl.pathname} (user: ${dbUrl.username || '-'})`);
  } catch {
    check('DATABASE_URL is parseable', false, DATABASE_URL);
  }
}

// --- Dependencies ---------------------------------------------------------
const serverRequire = createRequire(path.join(serverDir, 'package.json'));
const serverDeps = [
  'fastify', '@fastify/cors', '@fastify/multipart', 'pg', 'dotenv',
  'csv-parse', 'xlsx', 'zod', 'pdfjs-dist', 'mammoth',
  '@llamaindex/liteparse', 'bullmq', 'ioredis',
  ...(process.env.NODE_ENV === 'production' ? [] : ['typescript', 'tsx']),
];
const missingServer = serverDeps.filter((pkg) => !canResolve(serverRequire, pkg));
check('Server dependencies installed', missingServer.length === 0, missingServer.join(', '));

const clientRequire = createRequire(path.join(clientDir, 'package.json'));
const clientDeps = ['react', 'react-dom', 'vite', 'typescript', '@vitejs/plugin-react'];
if (!existsSync(path.join(clientDir, 'package.json'))) {
  info('Client dependencies', 'not present in the server image');
} else {
  const missingClient = clientDeps.filter((pkg) => !canResolve(clientRequire, pkg));
  check('Client dependencies installed', missingClient.length === 0, missingClient.join(', '));
}

// --- Ports ----------------------------------------------------------------
for (const port of [Number(PORT) || 3001, 5173]) {
  if (await portFree(port)) {
    check(`Port ${port} available for dev server`, true);
  } else {
    info(`Port ${port}`, 'already in use (a dev server may be running)');
  }
}

// --- Redis connectivity ----------------------------------------------------
if (REDIS_URL) {
  try {
    const redisUrl = new URL(REDIS_URL);
    const reachable = await tcpReachable(redisUrl.hostname, Number(redisUrl.port || 6379));
    check(`TCP ${redisUrl.hostname}:${redisUrl.port || 6379} reachable (Redis)`, reachable);
  } catch {
    check('REDIS_URL is parseable', false, REDIS_URL);
  }
}

// --- Ollama connectivity (best effort) ------------------------------------
if (OLLAMA_BASE_URL) {
  try {
    const ollamaUrl = new URL(OLLAMA_BASE_URL);
    const port = Number(ollamaUrl.port || (ollamaUrl.protocol === 'https:' ? 443 : 80));
    const reachable = await tcpReachable(ollamaUrl.hostname, port);
    info(`Ollama (${ollamaUrl.hostname}:${port})`, reachable ? 'reachable' : 'not reachable (AI features will degrade gracefully)');
  } catch {
    check('OLLAMA_BASE_URL is parseable', false, OLLAMA_BASE_URL);
  }
}

// --- Database connectivity ------------------------------------------------
if (dbUrl) {
  const host = dbUrl.hostname;
  const port = Number(dbUrl.port || 5432);
  const reachable = await tcpReachable(host, port);
  check(`TCP ${host}:${port} reachable`, reachable, reachable ? '' : 'connection refused or timed out');
  if (reachable) {
    const result = await pgConnect(DATABASE_URL);
    check('PostgreSQL login', result.ok, result.detail);
  }
}

// --- Report ---------------------------------------------------------------
console.log('\n=== file-parser-app environment check ===\n');
for (const r of results) {
  if (r.info) {
    console.log(`  INFO  ${r.name}: ${r.detail}`);
  } else {
    console.log(`  ${r.ok ? 'PASS' : 'FAIL'}  ${r.name}${r.detail ? ` — ${r.detail}` : ''}`);
  }
}

const failures = results.filter((r) => !r.info && !r.ok);
console.log(`\n${results.filter((r) => !r.info && r.ok).length} passed, ${failures.length} failed.\n`);
if (failures.length) process.exitCode = 1;
