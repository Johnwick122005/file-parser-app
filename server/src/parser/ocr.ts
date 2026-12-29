/** High-capacity pluggable document parsing & OCR tier.
 *
 *  Supports full-fidelity parsing across PDF, DOCX, PPTX, and Images:
 *    - 'llamaparse' : LlamaParse v2 Cloud API (agentic/multimodal tables, charts, diagrams, OCR)
 *    - 'ocria-nano' : Local CPU ONNX OCR + LayoutNet via @llamaindex/liteparse
 *    - 'liteparse'  : Local LiteParse with Tesseract backend
 *    - 'tesseract'  : Local tesseract-ocr + pdftoppm CLI
 *
 *  Default: when LLAMA_CLOUD_API_KEY is configured and OCR_BACKEND=llamaparse,
 *  LlamaParse runs as primary for rich documents with local ocria-nano as offline fallback.
 */
import { execFile } from 'node:child_process';
import { mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { cpus, tmpdir } from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { IMAGE_EXTENSIONS } from './detect.js';

const run = promisify(execFile);
const requireFromHere = createRequire(import.meta.url);

function envNumber(name: string, fallback: number): number {
  const raw = process.env[name];
  if (raw === undefined || raw.trim() === '') return fallback;
  const n = Number(raw);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

const ENABLED = (process.env.OCR_ENABLED ?? 'true').toLowerCase() !== 'false';
const LANG = process.env.OCR_LANG ?? 'eng';
const DPI = envNumber('OCR_DPI', 200);
const PDF_MIN_CHARS = envNumber('OCR_PDF_MIN_CHARS', 80);
const TIMEOUT_MS = envNumber('OCR_TIMEOUT_MS', 300_000);
const DEFAULT_POOL = Math.min(4, Math.max(2, cpus().length));
const LITEPARSE_POOL_SIZE = envNumber('LITEPARSE_POOL_SIZE', DEFAULT_POOL);
const LITEPARSE_PARSE_TIMEOUT_MS = envNumber('LITEPARSE_PARSE_TIMEOUT_MS', 120_000);
const OUTPUT_FORMAT = (process.env.OCR_OUTPUT_FORMAT ?? 'markdown').trim().toLowerCase();
const LLAMAPARSE_API_KEY = (process.env.LLAMA_CLOUD_API_KEY ?? process.env.OCRIA_API_KEY ?? '').trim();
const LLAMAPARSE_BASE_URL = (process.env.LLAMAPARSE_BASE_URL ?? 'https://api.cloud.llamaindex.ai').replace(/\/+$/, '');
const LLAMAPARSE_TIER = (process.env.LLAMAPARSE_TIER ?? 'agentic').trim();
const LLAMAPARSE_TIMEOUT_MS = envNumber('LLAMAPARSE_TIMEOUT_MS', 300_000);
const FALLBACK_MIN_CHARS = envNumber('OCR_FALLBACK_MIN_CHARS', 10);
const MAX_BUFFER = 50 * 1024 * 1024;

export function defaultWantMarkdown(): boolean {
  if (OUTPUT_FORMAT === 'markdown') return true;
  if (OUTPUT_FORMAT === 'text' || OUTPUT_FORMAT === 'json') return false;
  return (process.env.OCR_MARKDOWN ?? process.env.PDF_MARKDOWN ?? 'false').toLowerCase() === 'true';
}

export type OcrBackendName = 'tesseract' | 'liteparse' | 'ocria-nano' | 'llamaparse';
export type LiteParseBackend = 'tesseract' | 'ocria-nano';

export interface OcrDocumentOptions {
  markdown?: boolean;
  filename?: string;
  mime?: string;
}

export interface OcrDocumentResult {
  text: string;
  pageCount: number;
  meta?: Record<string, unknown>;
}

export interface PageComplexity {
  pageNumber: number;
  needsOcr: boolean;
  textLength: number;
  reasons: string[];
  layout?: { isComplex: boolean; reasons: string[] };
}

export interface OcrProvider {
  readonly name: string;
  ocrImage(buffer: Buffer, extension: string): Promise<string>;
  ocrPdf(buffer: Buffer): Promise<{ text: string; pageCount: number }>;
  /** Full-fidelity document parsing (PDF, DOCX, PPTX, Images). */
  ocrDocument?(buffer: Buffer, options?: OcrDocumentOptions): Promise<OcrDocumentResult>;
  /** Optional fast native per-page complexity analysis (LiteParse / PDFium). */
  isComplex?(buffer: Buffer): Promise<PageComplexity[]>;
}

function withTimeout<T>(work: Promise<T>, ms: number, label: string): Promise<T> {
  if (!Number.isFinite(ms) || ms <= 0) return work;
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`${label} timed out after ${ms}ms`)), ms);
    work.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (error) => {
        clearTimeout(timer);
        reject(error);
      },
    );
  });
}

function mimeForImageExt(ext: string): string {
  switch (ext) {
    case 'jpg':
    case 'jpeg':
      return 'image/jpeg';
    case 'webp':
      return 'image/webp';
    case 'gif':
      return 'image/gif';
    case 'bmp':
      return 'image/bmp';
    case 'tif':
    case 'tiff':
      return 'image/tiff';
    default:
      return 'image/png';
  }
}

/* ────────────────── 1. Local Tesseract CLI Provider ────────────────── */

export class TesseractOcr implements OcrProvider {
  readonly name = 'tesseract';

  private async tesseract(file: string, timeoutMs = TIMEOUT_MS): Promise<string> {
    const { stdout } = await run('tesseract', [file, 'stdout', '-l', LANG], {
      maxBuffer: MAX_BUFFER,
      timeout: Math.max(1000, timeoutMs),
    });
    return stdout.trim();
  }

  async ocrImage(buffer: Buffer, extension: string): Promise<string> {
    const dir = await mkdtemp(path.join(tmpdir(), 'fileparser-ocr-'));
    try {
      const input = path.join(dir, `page.${extension}`);
      await writeFile(input, buffer);
      return await this.tesseract(input);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }

  async ocrPdf(buffer: Buffer): Promise<{ text: string; pageCount: number }> {
    const deadline = Date.now() + TIMEOUT_MS;
    const dir = await mkdtemp(path.join(tmpdir(), 'fileparser-ocr-'));
    try {
      const input = path.join(dir, 'input.pdf');
      const prefix = path.join(dir, 'page');
      await writeFile(input, buffer);
      await run('pdftoppm', ['-r', String(DPI), '-png', input, prefix], {
        maxBuffer: MAX_BUFFER,
        timeout: Math.max(1000, deadline - Date.now()),
      });
      const pages = (await readdir(dir))
        .filter((f) => f.endsWith('.png'))
        .sort((a, b) => a.localeCompare(b, undefined, { numeric: true }));
      if (pages.length === 0) throw new Error('pdftoppm produced no page images');
      const chunks: string[] = [];
      for (const page of pages) {
        const remaining = deadline - Date.now();
        if (remaining <= 0) {
          throw new Error(`ocrPdf timed out after ${TIMEOUT_MS}ms`);
        }
        chunks.push(await this.tesseract(path.join(dir, page), remaining));
      }
      return { text: chunks.join('\n\n'), pageCount: pages.length };
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }
}

/* ────────────────── 2. Local LiteParse (PDFium + OCRia-nano / Tesseract) ────────────────── */

export interface LiteParseLike {
  parse(input: Buffer): Promise<{
    text: string;
    totalPages: number;
    pages: Array<{
      pageNum: number;
      text: string;
      markdown?: string;
      blocks?: Array<{
        kind: string;
        text?: string;
        level?: number;
        lines?: string[];
        header?: Array<{ text: string }>;
        rows?: Array<Array<{ text: string }>>;
      }>;
    }>;
  }>;
  isComplex(input: Buffer): Promise<PageComplexity[]>;
  close?(): void;
}

type LiteParseConstructor = new (config: Record<string, unknown>) => LiteParseLike;

interface LiteParseModule {
  LiteParse?: LiteParseConstructor;
  default?: LiteParseConstructor;
  models?: {
    pull(spec?: string, opts?: { quiet?: boolean }): Promise<string>;
    list(): Array<{ name: string; complete: boolean; path: string }>;
  };
}

function loadLiteParseModule(): LiteParseModule {
  return requireFromHere('@llamaindex/liteparse') as LiteParseModule;
}

function loadLiteParse(): LiteParseConstructor {
  const mod = loadLiteParseModule();
  const Ctor = mod.LiteParse ?? mod.default;
  if (!Ctor) throw new Error('@llamaindex/liteparse does not export LiteParse');
  return Ctor;
}

let modelEnsurePromise: Promise<void> | null = null;

/** Verifies ocria-nano weights are installed locally; pulls once if missing. */
export async function ensureOcriaNanoModel(): Promise<void> {
  if (!modelEnsurePromise) {
    modelEnsurePromise = (async () => {
      const mod = loadLiteParseModule();
      if (!mod.models) return;
      const installed = mod.models.list().find((m) => m.name === 'ocria-nano' && m.complete);
      if (installed) return;
      console.log('[ocr] Pulling local ocria-nano model weights...');
      await mod.models.pull('ocria-nano', { quiet: true });
      console.log('[ocr] Local ocria-nano model ready.');
    })().catch((err) => {
      modelEnsurePromise = null;
      throw err;
    });
  }
  return modelEnsurePromise;
}

export interface LiteParseOcrOptions {
  backend?: LiteParseBackend;
  markdown?: boolean;
  poolSize?: number;
  parseTimeoutMs?: number;
  timeoutMs?: number;
  maxPages?: number;
  dpi?: number;
  lang?: string;
  parser?: LiteParseLike;
}

export class LiteParseOcr implements OcrProvider {
  readonly name: string;
  private readonly options: LiteParseOcrOptions;
  private readonly parsers = new Map<string, Promise<LiteParseLike>>();

  constructor(options: LiteParseOcrOptions = {}) {
    this.options = options;
    this.name = options.backend === 'ocria-nano' ? 'ocria-nano' : 'liteparse';
  }

  private async parser(wantMarkdown?: boolean): Promise<LiteParseLike> {
    if (this.options.parser) return this.options.parser;
    const useMarkdown = wantMarkdown ?? this.options.markdown ?? defaultWantMarkdown();
    const formatKey = useMarkdown ? 'markdown' : (OUTPUT_FORMAT === 'json' ? 'json' : 'text');

    let existing = this.parsers.get(formatKey);
    if (!existing) {
      existing = (async () => {
        if (this.options.backend === 'ocria-nano') {
          await ensureOcriaNanoModel();
        }
        const config: Record<string, unknown> = {
          ocrEnabled: true,
          ocrLanguage: this.options.lang ?? LANG,
          ocrBackend: this.options.backend ?? 'tesseract',
          outputFormat: formatKey,
          extractBlocks: true,
          quiet: true,
          dpi: this.options.dpi ?? DPI,
          maxPages: this.options.maxPages ?? 2000,
        };
        const poolSize = this.options.poolSize ?? (LITEPARSE_POOL_SIZE > 0 ? LITEPARSE_POOL_SIZE : undefined);
        if (poolSize !== undefined && poolSize > 0) {
          config.poolSize = poolSize;
          config.parseTimeoutMs = this.options.parseTimeoutMs ?? LITEPARSE_PARSE_TIMEOUT_MS;
        }
        return new (loadLiteParse())(config);
      })().catch((err) => {
        this.parsers.delete(formatKey);
        throw err;
      });
      this.parsers.set(formatKey, existing);
    }
    return existing;
  }

  async isComplex(buffer: Buffer): Promise<PageComplexity[]> {
    const parser = await this.parser(false);
    return withTimeout(
      parser.isComplex(buffer),
      this.options.timeoutMs ?? TIMEOUT_MS,
      'liteparse isComplex',
    );
  }

  async ocrDocument(
    buffer: Buffer,
    options: OcrDocumentOptions = {},
  ): Promise<OcrDocumentResult> {
    const wantMarkdown = options.markdown ?? this.options.markdown ?? defaultWantMarkdown();
    const parser = await this.parser(wantMarkdown);
    const result = await withTimeout(
      parser.parse(buffer),
      this.options.timeoutMs ?? TIMEOUT_MS,
      'liteparse parse',
    );
    const pages = result.pages ?? [];
    const text = wantMarkdown && pages.length > 0
      ? pages.map((page) => page.markdown || page.text || '').join('\n\n')
      : (result.text || pages.map((page) => page.text || '').join('\n\n'));

    // Preserve ALL pages and ALL blocks without truncation.
    const structuredPages = pages.map((page) => ({
      page: page.pageNum,
      chars: (page.markdown || page.text || '').trim().length,
      text: (page.markdown || page.text || '').trim(),
      ...(page.blocks && page.blocks.length > 0
        ? {
            blocks: page.blocks.map((b) => ({
              kind: b.kind,
              ...(b.level !== undefined ? { level: b.level } : {}),
              ...(b.text ? { text: b.text } : {}),
              ...(b.lines ? { lines: b.lines } : {}),
              ...(b.header ? { header: b.header.map((c) => c.text) } : {}),
              ...(b.rows ? { rows: b.rows.map((r) => r.map((c) => c.text)) } : {}),
            })),
          }
        : {}),
    }));

    return {
      text: text.trim(),
      pageCount: result.totalPages || pages.length,
      meta: {
        pageChars: pages.map((page) => (page.text || page.markdown || '').trim().length),
        markdown: wantMarkdown,
        ocrBackend: this.name,
        liteparseBackend: this.options.backend ?? 'tesseract',
        pages: structuredPages,
      },
    };
  }

  async ocrPdf(buffer: Buffer): Promise<{ text: string; pageCount: number }> {
    const { text, pageCount } = await this.ocrDocument(buffer);
    return { text, pageCount };
  }

  async ocrImage(buffer: Buffer, _extension: string): Promise<string> {
    const { text } = await this.ocrDocument(buffer);
    return text;
  }
}

/* ────────────────── 3. Hosted LlamaParse v2 Cloud Provider (Full Fidelity) ────────────────── */

export interface LlamaParseOcrOptions {
  apiKey?: string;
  baseUrl?: string;
  tier?: string;
  timeoutMs?: number;
  pollIntervalMs?: number;
}

interface LlamaParseItem {
  type?: string;
  level?: number;
  value?: string;
  md?: string;
  rows?: unknown[][];
  items?: Array<{ value?: string }>;
}

interface LlamaParsePollResponse {
  status?: string;
  job?: {
    id?: string;
    status?: string;
    error_message?: string | null;
    tier?: string;
  };
  markdown?: { pages?: Array<{ page_number?: number; markdown?: string }> } | null;
  text?: { pages?: Array<{ page_number?: number; text?: string }> } | null;
  items?: { pages?: Array<{ page_number?: number; items?: LlamaParseItem[] }> } | null;
  markdown_full?: string | null;
  text_full?: string | null;
}

function mapLlamaItemsToBlocks(items: LlamaParseItem[] | undefined) {
  if (!items || items.length === 0) return undefined;
  const blocks: Array<Record<string, unknown>> = [];
  for (const item of items) {
    const kind = (item.type ?? 'text').toLowerCase();
    if (kind === 'heading') {
      blocks.push({ kind: 'heading', level: item.level ?? 2, text: item.value ?? item.md ?? '' });
    } else if (kind === 'table' && Array.isArray(item.rows) && item.rows.length > 0) {
      const stringRows = item.rows.map((r) => (Array.isArray(r) ? r.map((c) => String(c ?? '')) : [String(r ?? '')]));
      blocks.push({
        kind: 'table',
        header: stringRows[0],
        rows: stringRows.slice(1),
      });
    } else if (kind === 'list' && Array.isArray(item.items)) {
      for (const li of item.items) {
        if (li.value) blocks.push({ kind: 'list_item', text: li.value });
      }
    } else if (kind === 'code') {
      blocks.push({ kind: 'code', lines: String(item.value ?? item.md ?? '').split('\n') });
    } else {
      const text = String(item.value ?? item.md ?? '').trim();
      if (text) blocks.push({ kind: 'paragraph', text });
    }
  }
  return blocks.length > 0 ? blocks : undefined;
}

export class LlamaParseOcr implements OcrProvider {
  readonly name = 'llamaparse';
  private readonly apiKey: string;
  private readonly baseUrl: string;
  private readonly tier: string;
  private readonly timeoutMs: number;
  private readonly pollIntervalMs: number;

  constructor(options: LlamaParseOcrOptions = {}) {
    this.apiKey = (options.apiKey ?? LLAMAPARSE_API_KEY).trim();
    this.baseUrl = (options.baseUrl ?? LLAMAPARSE_BASE_URL).replace(/\/+$/, '');
    this.tier = (options.tier ?? LLAMAPARSE_TIER).trim() || 'agentic';
    this.timeoutMs = options.timeoutMs ?? LLAMAPARSE_TIMEOUT_MS;
    this.pollIntervalMs = options.pollIntervalMs ?? 1500;
  }

  private async parseRemote(
    buffer: Buffer,
    filename: string,
    mime: string,
    wantMarkdown: boolean,
  ): Promise<OcrDocumentResult> {
    if (!this.apiKey) {
      throw new Error('LlamaParse requires LLAMA_CLOUD_API_KEY (or OCRIA_API_KEY)');
    }

    const deadline = Date.now() + this.timeoutMs;
    const form = new FormData();
    form.append('file', new Blob([new Uint8Array(buffer)], { type: mime }), filename);
    form.append('configuration', JSON.stringify({ tier: this.tier, version: 'latest' }));

    const uploadRes = await fetch(`${this.baseUrl}/api/v2/parse/upload`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${this.apiKey}` },
      body: form,
      signal: AbortSignal.timeout(Math.min(60_000, this.timeoutMs)),
    });

    if (!uploadRes.ok) {
      const errBody = (await uploadRes.text()).slice(0, 300);
      throw new Error(`LlamaParse upload failed (${uploadRes.status}): ${errBody}`);
    }

    const uploaded = (await uploadRes.json()) as { id?: string };
    if (!uploaded.id) throw new Error('LlamaParse upload did not return a job id');

    while (Date.now() < deadline) {
      const remaining = Math.max(2000, deadline - Date.now());
      const pollRes = await fetch(
        `${this.baseUrl}/api/v2/parse/${encodeURIComponent(uploaded.id)}?expand=markdown,text,items`,
        {
          headers: { Authorization: `Bearer ${this.apiKey}` },
          signal: AbortSignal.timeout(Math.min(20_000, remaining)),
        },
      );

      if (!pollRes.ok) {
        const errBody = (await pollRes.text()).slice(0, 300);
        throw new Error(`LlamaParse poll failed (${pollRes.status}): ${errBody}`);
      }

      const data = (await pollRes.json()) as LlamaParsePollResponse;
      const status = (data.job?.status ?? data.status ?? '').toUpperCase();

      if (status === 'COMPLETED' || status === 'SUCCESS') {
        const mdPages = data.markdown?.pages ?? [];
        const txtPages = data.text?.pages ?? [];
        const itemPages = data.items?.pages ?? [];
        const totalPages = Math.max(mdPages.length, txtPages.length, itemPages.length);

        const structuredPages: Array<Record<string, unknown>> = [];
        const pageChunks: string[] = [];

        for (let i = 0; i < totalPages; i++) {
          const md = mdPages[i]?.markdown?.trim() ?? '';
          const txt = txtPages[i]?.text?.trim() ?? '';
          const pageNum = mdPages[i]?.page_number ?? txtPages[i]?.page_number ?? itemPages[i]?.page_number ?? i + 1;
          const pageContent = wantMarkdown ? (md || txt) : (txt || md);
          const blocks = mapLlamaItemsToBlocks(itemPages[i]?.items);
          pageChunks.push(pageContent);
          structuredPages.push({
            page: pageNum,
            chars: pageContent.length,
            text: pageContent,
            ...(blocks ? { blocks } : {}),
          });
        }

        const fullFallback = wantMarkdown
          ? (data.markdown_full || data.text_full || '')
          : (data.text_full || data.markdown_full || '');
        const text = (pageChunks.filter(Boolean).join('\n\n') || fullFallback).trim();
        const pageCount = Math.max(totalPages, text ? 1 : 0);

        return {
          text,
          pageCount,
          meta: {
            markdown: wantMarkdown && (mdPages.length > 0 || Boolean(data.markdown_full)),
            ocrBackend: this.name,
            llamaParseJobId: uploaded.id,
            llamaParseTier: data.job?.tier ?? this.tier,
            pages: structuredPages.length > 0
              ? structuredPages
              : [{ page: 1, chars: text.length, text }],
          },
        };
      }

      if (status === 'FAILED' || status === 'ERROR' || status === 'CANCELLED') {
        throw new Error(`LlamaParse job ${uploaded.id} ${status}: ${data.job?.error_message ?? 'unknown error'}`);
      }

      await new Promise((resolve) => setTimeout(resolve, this.pollIntervalMs));
    }

    throw new Error(`LlamaParse job ${uploaded.id} timed out after ${this.timeoutMs}ms`);
  }

  async ocrDocument(
    buffer: Buffer,
    options: OcrDocumentOptions = {},
  ): Promise<OcrDocumentResult> {
    const wantMarkdown = options.markdown ?? defaultWantMarkdown();
    const filename = options.filename || 'document.pdf';
    const mime = options.mime || 'application/pdf';
    return this.parseRemote(buffer, filename, mime, wantMarkdown);
  }

  async ocrPdf(buffer: Buffer): Promise<{ text: string; pageCount: number }> {
    const { text, pageCount } = await this.ocrDocument(buffer);
    return { text, pageCount };
  }

  async ocrImage(buffer: Buffer, extension: string): Promise<string> {
    const ext = safeExtension(extension);
    const { text } = await this.parseRemote(
      buffer,
      `image.${ext}`,
      mimeForImageExt(ext),
      defaultWantMarkdown(),
    );
    return text;
  }
}

/* ────────────────── 4. Primary + Fallback Wrapper ────────────────── */

export class FallbackOcrProvider implements OcrProvider {
  readonly name: string;

  constructor(
    readonly primary: OcrProvider,
    readonly fallback: OcrProvider,
  ) {
    this.name = `${primary.name} -> ${fallback.name}`;
  }

  async isComplex(buffer: Buffer): Promise<PageComplexity[]> {
    if (this.primary.isComplex) return this.primary.isComplex(buffer);
    if (this.fallback.isComplex) return this.fallback.isComplex(buffer);
    return [];
  }

  async ocrDocument(
    buffer: Buffer,
    options: OcrDocumentOptions = {},
  ): Promise<OcrDocumentResult> {
    let primaryErr: unknown;
    try {
      const res = this.primary.ocrDocument
        ? await this.primary.ocrDocument(buffer, options)
        : await this.primary.ocrPdf(buffer).then((r) => ({ ...r, meta: { ocrBackend: this.primary.name } }));

      if (res.text.trim().length >= FALLBACK_MIN_CHARS) {
        return {
          ...res,
          meta: {
            ...(res.meta ?? {}),
            ocrBackend: (res.meta?.ocrBackend as string | undefined) ?? this.primary.name,
            ocrFallbackUsed: false,
          },
        };
      }
      primaryErr = new Error(
        `Primary OCR (${this.primary.name}) returned sparse output (${res.text.trim().length} chars)`,
      );
    } catch (err) {
      primaryErr = err;
    }

    console.warn(`[ocr] Primary (${this.primary.name}) failed/sparse, falling back to ${this.fallback.name}:`, primaryErr);
    const fb = this.fallback.ocrDocument
      ? await this.fallback.ocrDocument(buffer, options)
      : await this.fallback.ocrPdf(buffer).then((r) => ({ ...r, meta: { ocrBackend: this.fallback.name } }));

    return {
      ...fb,
      meta: {
        ...(fb.meta ?? {}),
        ocrBackend: this.fallback.name,
        ocrFallbackUsed: true,
        ocrFallbackFrom: this.primary.name,
        ocrFallbackReason: String(primaryErr).slice(0, 200),
      },
    };
  }

  async ocrPdf(buffer: Buffer): Promise<{ text: string; pageCount: number }> {
    const { text, pageCount } = await this.ocrDocument(buffer);
    return { text, pageCount };
  }

  async ocrImage(buffer: Buffer, extension: string): Promise<string> {
    let primaryErr: unknown;
    try {
      const text = await this.primary.ocrImage(buffer, extension);
      if (text.trim().length >= FALLBACK_MIN_CHARS) return text;
      primaryErr = new Error(
        `Primary image OCR (${this.primary.name}) returned sparse output (${text.trim().length} chars)`,
      );
    } catch (err) {
      primaryErr = err;
    }

    console.warn(`[ocr] Primary image OCR (${this.primary.name}) failed/sparse, falling back to ${this.fallback.name}:`, primaryErr);
    return this.fallback.ocrImage(buffer, extension);
  }
}

/* ────────────────── Provider Selection & Exports ────────────────── */

function selectedBackend(): OcrBackendName {
  const value = (process.env.OCR_BACKEND ?? (LLAMAPARSE_API_KEY ? 'llamaparse' : 'ocria-nano')).trim().toLowerCase();
  if (value === 'llamaparse' || value === 'llama-parse') return 'llamaparse';
  if (value === 'liteparse') return 'liteparse';
  if (value === 'ocria-nano' || value === 'ocria_nano') return 'ocria-nano';
  return 'tesseract';
}

function createSingleProvider(kind: OcrBackendName): OcrProvider {
  const sharedLiteOpts: LiteParseOcrOptions = {
    markdown: defaultWantMarkdown(),
    poolSize: LITEPARSE_POOL_SIZE > 0 ? LITEPARSE_POOL_SIZE : undefined,
    parseTimeoutMs: LITEPARSE_PARSE_TIMEOUT_MS,
  };
  switch (kind) {
    case 'llamaparse':
      return new LlamaParseOcr();
    case 'liteparse':
      return new LiteParseOcr(sharedLiteOpts);
    case 'ocria-nano':
      return new LiteParseOcr({ ...sharedLiteOpts, backend: 'ocria-nano' });
    default:
      return new TesseractOcr();
  }
}

function defaultProvider(): OcrProvider {
  const rawPrimary = selectedBackend();
  const primaryKind: OcrBackendName =
    rawPrimary === 'llamaparse' && !LLAMAPARSE_API_KEY ? 'ocria-nano' : rawPrimary;
  const primary = createSingleProvider(primaryKind);

  const rawFallback = (process.env.OCR_FALLBACK_BACKEND ?? '').trim().toLowerCase();
  if (rawFallback === 'none' || rawFallback === 'false' || rawFallback === 'off') {
    return primary;
  }

  const fallbackKind: OcrBackendName | null =
    rawFallback === 'llamaparse' || rawFallback === 'llama-parse'
      ? 'llamaparse'
      : rawFallback === 'ocria-nano' || rawFallback === 'ocria_nano'
        ? 'ocria-nano'
        : rawFallback === 'liteparse'
          ? 'liteparse'
          : rawFallback === 'tesseract'
            ? 'tesseract'
            : primaryKind === 'llamaparse'
              ? 'ocria-nano'
              : LLAMAPARSE_API_KEY
                ? 'llamaparse'
                : null;

  if (!fallbackKind || fallbackKind === primaryKind) return primary;
  if (fallbackKind === 'llamaparse' && !LLAMAPARSE_API_KEY) return primary;

  return new FallbackOcrProvider(primary, createSingleProvider(fallbackKind));
}

let active: OcrProvider = defaultProvider();

export function setOcrProvider(provider: OcrProvider): void {
  active = provider;
}

export function ocrProvider(): OcrProvider {
  return active;
}

/** True when LlamaParse cloud is the primary rich-document engine (PDF/DOCX/PPTX/Images). */
export function isRichCloudPrimary(): boolean {
  const current = active;
  const primaryName = current instanceof FallbackOcrProvider ? current.primary.name : current.name;
  return ENABLED && primaryName === 'llamaparse' && Boolean(LLAMAPARSE_API_KEY);
}

export function ocrStatus() {
  const current = active;
  const primary = current instanceof FallbackOcrProvider ? current.primary.name : current.name;
  const fallback = current instanceof FallbackOcrProvider ? current.fallback.name : null;
  return {
    enabled: ENABLED,
    primary,
    fallback,
    llamaparseConfigured: Boolean(LLAMAPARSE_API_KEY),
    llamaparseTier: LLAMAPARSE_API_KEY ? LLAMAPARSE_TIER : null,
    outputFormat: defaultWantMarkdown() ? 'markdown' : 'text',
  };
}

export function ocrEnabled(): boolean {
  return ENABLED;
}

export function pdfNeedsOcr(text: string, pageCount: number): boolean {
  return ENABLED && text.trim().length < PDF_MIN_CHARS * Math.max(1, pageCount);
}

export function pageNeedsOcr(chars: number, threshold = PDF_MIN_CHARS): boolean {
  return ENABLED && (!Number.isFinite(chars) || chars < threshold);
}

export function ocrDecisionForPages(pageChars: number[], threshold = PDF_MIN_CHARS): boolean[] {
  return pageChars.map((chars) => pageNeedsOcr(chars, threshold));
}

export function pdfPagesNeedOcr(
  pageChars: unknown,
  text: string,
  pageCount: number,
): boolean {
  if (!ENABLED) return false;
  if (
    Array.isArray(pageChars) &&
    pageChars.length > 0 &&
    pageChars.every((n) => typeof n === 'number' && Number.isFinite(n))
  ) {
    return (pageChars as number[]).some((chars) => chars < PDF_MIN_CHARS);
  }
  return pdfNeedsOcr(text, pageCount);
}

/** Uses LiteParse/PDFium complexity analysis when available to catch scans, garbled fonts, and complex tables. */
export async function pdfNeedsAdvancedOcr(
  buffer: Buffer,
  pageChars: unknown,
  text: string,
  pageCount: number,
): Promise<{ needed: boolean; reason: string }> {
  if (!ENABLED) return { needed: false, reason: 'OCR disabled' };
  if (isRichCloudPrimary()) {
    return { needed: true, reason: `Full-fidelity rich parsing via LlamaParse (${LLAMAPARSE_TIER})` };
  }
  if (pdfPagesNeedOcr(pageChars, text, pageCount)) {
    return { needed: true, reason: 'Sparse native text detected' };
  }
  if (active.isComplex) {
    try {
      const pages = await withTimeout(active.isComplex(buffer), 20_000, 'ocr isComplex');
      const complexPages = pages.filter((p) => p.needsOcr || p.layout?.isComplex);
      if (complexPages.length > 0) {
        const reasons = Array.from(
          new Set(
            complexPages.flatMap((p) => [...(p.reasons ?? []), ...(p.layout?.reasons ?? [])]),
          ),
        );
        return {
          needed: true,
          reason: `Complex layout/scan on ${complexPages.length} page(s): ${reasons.join(', ') || 'layout'}`,
        };
      }
    } catch (err) {
      console.warn('[ocr] isComplex check failed, falling back to pageChars heuristic:', err);
    }
  }
  return { needed: false, reason: 'Native text sufficient' };
}

function safeExtension(extension: string): string {
  const ext = extension.toLowerCase().replace(/^\./, '');
  if (!/^[a-z0-9]{1,5}$/.test(ext) || !IMAGE_EXTENSIONS.has(ext)) {
    throw new Error(`Unsupported image extension: ${extension}`);
  }
  return ext;
}

export async function ocrImage(buffer: Buffer, extension: string): Promise<string> {
  return withTimeout(
    active.ocrImage(buffer, safeExtension(extension)),
    TIMEOUT_MS + 10_000,
    'ocrImage',
  );
}

export async function ocrPdf(buffer: Buffer): Promise<{ text: string; pageCount: number }> {
  return withTimeout(active.ocrPdf(buffer), TIMEOUT_MS + 10_000, 'ocrPdf');
}

/** Rich document parsing for PDF, DOCX, PPTX, and Images. */
export async function ocrDocument(
  buffer: Buffer,
  options: OcrDocumentOptions = {},
): Promise<OcrDocumentResult> {
  if (active.ocrDocument) {
    return withTimeout(
      active.ocrDocument(buffer, options),
      TIMEOUT_MS + 10_000,
      'ocrDocument',
    );
  }
  const { text, pageCount } = await ocrPdf(buffer);
  return { text, pageCount, meta: { markdown: false, ocrBackend: active.name } };
}
