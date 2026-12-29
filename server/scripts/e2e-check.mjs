/**
 * End-to-end smoke check for the file-parser API.
 *
 * Run with: node server/scripts/e2e-check.mjs
 * Override the target with: BASE_URL=http://localhost:3001 node server/scripts/e2e-check.mjs
 *
 * Uses only Node built-ins (global fetch, fs, path) — no extra dependencies.
 */
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const BASE = (process.env.BASE_URL ?? 'http://localhost:5173').replace(/\/+$/, '');
const scriptsDir = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.dirname(path.dirname(scriptsDir));
const samplesDir = path.join(rootDir, 'samples');

// Same set of files for both /preview and /upload.
const SAMPLES = [
  { file: 'people.csv', mime: 'text/csv' },
  { file: 'bulk.tsv', mime: 'text/tab-separated-values' },
  { file: 'orders.json', mime: 'application/json' },
  { file: 'people.xlsx', mime: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' },
  { file: 'report.ods', mime: 'application/vnd.oasis.opendocument.spreadsheet' },
  { file: 'dummy.pdf', mime: 'application/pdf' },
  { file: 'report.docx', mime: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document' },
  { file: 'invoice.png', mime: 'image/png' },
  { file: 'notes.txt', mime: 'text/plain' },
  { file: 'broken.csv', mime: 'text/csv' },
];

const POLL_MS = 2000;
const TIMEOUT_MS = 60_000;
const problems = [];

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function asJson(res) {
  try {
    return await res.json();
  } catch {
    return null;
  }
}

/** Tracks any non-2xx response (or transport failure) as a problem. */
async function request(url, options, label) {
  try {
    const res = await fetch(url, options);
    if (!res.ok) problems.push(`${label}: HTTP ${res.status}`);
    return res;
  } catch (err) {
    problems.push(`${label}: request failed (${err.message})`);
    return null;
  }
}

async function makeForm(sample) {
  const bytes = await readFile(path.join(samplesDir, sample.file));
  const form = new FormData();
  form.append('file', new Blob([bytes], { type: sample.mime }), path.basename(sample.file));
  return form;
}

async function main() {
  console.log(`E2E check against ${BASE}\n`);

  // --- Health -------------------------------------------------------------
  const healthRes = await request(`${BASE}/api/health`, {}, 'health');
  const health = healthRes ? await asJson(healthRes) : null;
  console.log(`health -> HTTP ${healthRes?.status ?? 'ERR'} ok=${health?.ok ?? '-'} database=${health?.database ?? '-'}`);
  if (health?.ollama !== undefined) console.log(`  ollama=${JSON.stringify(health.ollama)}`);

  // --- Admin stats --------------------------------------------------------
  const adminRes = await request(`${BASE}/api/admin/queue/stats`, {}, 'admin queue stats');
  const adminStats = adminRes ? await asJson(adminRes) : null;
  console.log(`admin queue stats -> HTTP ${adminRes?.status ?? 'ERR'} ${JSON.stringify(adminStats)}`);

  // --- Preview ------------------------------------------------------------
  console.log('\nPreview:');
  for (const sample of SAMPLES) {
    const form = await makeForm(sample);
    const res = await request(`${BASE}/api/preview`, { method: 'POST', body: form }, `preview ${sample.file}`);
    const data = res ? await asJson(res) : null;
    const quarantined = Array.isArray(data?.quarantined) ? data.quarantined.length : 0;
    const error = data?.error ? ` error=${String(data.error).slice(0, 120)}` : '';
    console.log(
      `${sample.file} -> detected=${data?.detected ?? '-'} kind=${data?.kind ?? '-'} ` +
        `count=${data?.count ?? 0} quarantined=${quarantined}${error} (HTTP ${res?.status ?? 'ERR'})`,
    );
  }

  // --- Upload -------------------------------------------------------------
  console.log('\nUpload:');
  const uploads = [];
  for (const sample of SAMPLES) {
    const form = await makeForm(sample);
    const res = await request(`${BASE}/api/upload`, { method: 'POST', body: form }, `upload ${sample.file}`);
    const data = res ? await asJson(res) : null;
    if (res?.status === 202 && data?.fileId != null) {
      const fileId = Number(data.fileId);
      uploads.push({ file: sample.file, fileId });
      console.log(`${sample.file} -> queued fileId=${fileId} detected=${data.detected ?? '-'} (HTTP ${res.status})`);
    } else {
      const error = data?.error ? ` error=${String(data.error).slice(0, 120)}` : '';
      console.log(`${sample.file} -> not queued${error} (HTTP ${res?.status ?? 'ERR'})`);
      problems.push(`upload ${sample.file}: expected HTTP 202 with fileId`);
    }
  }

  // --- Poll records -------------------------------------------------------
  let finalRecords = [];
  let pending = [];
  let timedOut = false;

  if (uploads.length === 0) {
    console.log('\nNo uploads were queued; skipping record polling.');
  } else {
    console.log(`\nPolling /api/records every ${POLL_MS / 1000}s for ${uploads.length} file(s)...`);
    const deadline = Date.now() + TIMEOUT_MS;
    let attempt = 0;

    while (true) {
      attempt += 1;
      const res = await request(`${BASE}/api/records?limit=200`, {}, `records poll #${attempt}`);
      const data = res ? await asJson(res) : null;
      finalRecords = Array.isArray(data) ? data : [];

      const byId = new Map(finalRecords.map((r) => [Number(r.id), r]));
      pending = uploads.filter((u) => {
        const record = byId.get(u.fileId);
        if (!record) return true; // not visible yet — keep waiting
        return record.status === 'queued' || record.status === 'processing';
      });

      console.log(`  poll #${attempt}: ${pending.length} pending`);
      if (pending.length === 0) break;
      if (Date.now() >= deadline) {
        timedOut = true;
        break;
      }
      await sleep(POLL_MS);
    }
  }

  // --- Final per-file results --------------------------------------------
  console.log('\nRecords:');
  const byId = new Map(finalRecords.map((r) => [Number(r.id), r]));
  for (const u of uploads) {
    const record = byId.get(u.fileId);
    const error = record?.error ? ` error=${String(record.error).slice(0, 160)}` : '';
    console.log(
      `${u.file} -> status=${record?.status ?? 'missing'} ` +
        `record_count=${record?.record_count ?? 0}${error}`,
    );
    if (!record || record.status === 'failed') {
      problems.push(`${u.file}: terminal status=${record?.status ?? 'missing'}${error}`);
    }
  }
  if (pending.length > 0) {
    for (const u of pending) {
      console.log(`${u.file} -> still queued/processing after ${TIMEOUT_MS / 1000}s (fileId=${u.fileId})`);
    }
  }

  // --- Verdict ------------------------------------------------------------
  if (timedOut) problems.push(`${pending.length} file(s) still queued/processing after ${TIMEOUT_MS / 1000}s`);
  if (problems.length) {
    console.log(`\nFAILED (${problems.length}):`);
    for (const p of problems) console.log(`  - ${p}`);
    process.exitCode = 1;
  } else {
    console.log('\nOK: all requests succeeded and all uploads completed cleanly.');
  }
}

try {
  await main();
} catch (err) {
  console.error(`E2E check aborted: ${err.stack ?? err}`);
  process.exitCode = 1;
}
