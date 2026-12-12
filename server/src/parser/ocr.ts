/** Pluggable OCR tier. Local Tesseract is the default; LiteParse (including its
 *  OCRia-nano models) can be selected with OCR_BACKEND without touching the
 *  parsing pipeline. LiteParse is loaded lazily so the default build never
 *  loads its native binary. */
import { execFile } from 'node:child_process';
import { mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { IMAGE_EXTENSIONS } from './detect.js';

const run = promisify(execFile);
const requireFromHere = createRequire(import.meta.url);

const ENABLED = (process.env.OCR_ENABLED ?? 'true').toLowerCase() !== 'false';
const LANG = process.env.OCR_LANG ?? 'eng';
const DPI = Number(process.env.OCR_DPI ?? 200);
const PDF_MIN_CHARS = Number(process.env.OCR_PDF_MIN_CHARS ?? 80);
const TIMEOUT_MS = Number(process.env.OCR_TIMEOUT_MS ?? 120_000);
const MAX_BUFFER = 20 * 1024 * 1024;

export type OcrBackendName = 'tesseract' | 'liteparse' | 'ocria-nano';
export type LiteParseBackend = 'tesseract' | 'ocria-nano';

export interface OcrDocumentResult {
  text: string;
  pageCount: number;
  meta?: Record<string, unknown>;
}

export interface OcrProvider {
  readonly name: string;
  ocrImage(buffer: Buffer, extension: string): Promise<string>;
  ocrPdf(buffer: Buffer): Promise<{ text: string; pageCount: number }>;
  /** Optional richer path used by the pipeline for markdown-capable backends. */
  ocrDocument?(buffer: Buffer, options?: { markdown?: boolean }): Promise<OcrDocumentResult>;
}

class TesseractOcr implements OcrProvider {
  readonly name = 'tesseract';

  private async tesseract(file: string): Promise<string> {
    const { stdout } = await run('tesseract', [file, 'stdout', '-l', LANG], {
      maxBuffer: MAX_BUFFER,
      timeout: TIMEOUT_MS,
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
    const dir = await mkdtemp(path.join(tmpdir(), 'fileparser-ocr-'));
    try {
      const input = path.join(dir, 'input.pdf');
      const prefix = path.join(dir, 'page');
      await writeFile(input, buffer);
      await run('pdftoppm', ['-r', String(DPI), '-png', input, prefix], {
        maxBuffer: MAX_BUFFER,
        timeout: TIMEOUT_MS,
      });
      const pages = (await readdir(dir))
        .filter((f) => f.endsWith('.png'))
        .sort((a, b) => a.localeCompare(b, undefined, { numeric: true }));
      if (pages.length === 0) throw new Error('pdftoppm produced no page images');
      const chunks: string[] = [];
      for (const page of pages) chunks.push(await this.tesseract(path.join(dir, page)));
      return { text: chunks.join('\n\n'), pageCount: pages.length };
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }
}

/** Minimal structural view of the LiteParse instance we depend on. */
export interface PageComplexity {
  pageNumber: number;
  needsOcr: boolean;
  textLength: number;
  reasons: string[];
}

export interface LiteParseLike {
  parse(input: Buffer): Promise<{
    text: string;
    totalPages: number;
    pages: Array<{ pageNum: number; text: string; markdown?: string }>;
  }>;
  isComplex(input: Buffer): Promise<PageComplexity[]>;
  close?(): void;
}

type LiteParseConstructor = new (config: Record<string, unknown>) => LiteParseLike;

function loadLiteParse(): LiteParseConstructor {
  const mod = requireFromHere('@llamaindex/liteparse') as {
    LiteParse?: LiteParseConstructor;
    default?: LiteParseConstructor;
  };
  const Ctor = mod.LiteParse ?? mod.default;
  if (!Ctor) throw new Error('@llamaindex/liteparse does not export LiteParse');
  return Ctor;
}

/** Reject rather than hang forever. Note: without a LiteParse pool this stops
 *  waiting on the caller, but cannot kill the in-process native parse. */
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

export interface LiteParseOcrOptions {
  /** OCR engine LiteParse uses internally. */
  backend?: LiteParseBackend;
  /** Render pages as Markdown even when outputFormat is text (page.markdown). */
  markdown?: boolean;
  /** Route parses through persistent workers (allows hard per-parse deadlines). */
  poolSize?: number;
  /** Hard per-parse deadline; requires poolSize. */
  parseTimeoutMs?: number;
  /** Wall-clock timeout applied to parse()/isComplex() calls. */
  timeoutMs?: number;
  maxPages?: number;
  dpi?: number;
  lang?: string;
  /** Inject a pre-configured parser (e.g. a warmed pool created in worker.ts). */
  parser?: LiteParseLike;
}

export class LiteParseOcr implements OcrProvider {
  readonly name: string;
  private readonly options: LiteParseOcrOptions;
  private parserPromise: Promise<LiteParseLike> | null = null;

  constructor(options: LiteParseOcrOptions = {}) {
    this.options = options;
    this.name = options.backend === 'ocria-nano' ? 'ocria-nano' : 'liteparse';
  }

  private async parser(): Promise<LiteParseLike> {
    if (this.options.parser) return this.options.parser;
    if (!this.parserPromise) {
      const config: Record<string, unknown> = {
        ocrEnabled: true,
        ocrLanguage: this.options.lang ?? LANG,
        ocrBackend: this.options.backend ?? 'tesseract',
        outputFormat: this.options.markdown ? 'markdown' : 'text',
        quiet: true,
        dpi: this.options.dpi ?? DPI,
        maxPages: this.options.maxPages ?? 1000,
      };
      if (this.options.poolSize !== undefined) {
        config.poolSize = this.options.poolSize;
        config.parseTimeoutMs = this.options.parseTimeoutMs ?? TIMEOUT_MS;
      }
      this.parserPromise = Promise.resolve(new (loadLiteParse())(config));
    }
    return this.parserPromise;
  }

  /** Cheap per-page complexity verdicts straight from LiteParse. */
  async isComplex(buffer: Buffer): Promise<PageComplexity[]> {
    const parser = await this.parser();
    return withTimeout(
      parser.isComplex(buffer),
      this.options.timeoutMs ?? TIMEOUT_MS,
      'liteparse isComplex',
    );
  }

  async ocrDocument(
    buffer: Buffer,
    options: { markdown?: boolean } = {},
  ): Promise<OcrDocumentResult> {
    const parser = await this.parser();
    const result = await withTimeout(
      parser.parse(buffer),
      this.options.timeoutMs ?? TIMEOUT_MS,
      'liteparse parse',
    );
    const pages = result.pages ?? [];
    const wantMarkdown = options.markdown ?? this.options.markdown ?? false;
    const text = wantMarkdown && pages.length > 0
      ? pages.map((page) => page.markdown || page.text || '').join('\n\n')
      : (result.text || pages.map((page) => page.text || '').join('\n\n'));

    return {
      text,
      pageCount: result.totalPages || pages.length,
      meta: {
        pageChars: pages.map((page) => (page.text || page.markdown || '').trim().length),
        markdown: wantMarkdown,
        liteparseBackend: this.options.backend ?? 'tesseract',
      },
    };
  }

  async ocrPdf(buffer: Buffer): Promise<{ text: string; pageCount: number }> {
    const { text, pageCount } = await this.ocrDocument(buffer);
    return { text, pageCount };
  }

  async ocrImage(buffer: Buffer, _extension: string): Promise<string> {
    // LiteParse converts images to PDF internally, so the extension is not needed.
    const { text } = await this.ocrDocument(buffer);
    return text;
  }
}

function selectedBackend(): OcrBackendName {
  const value = (process.env.OCR_BACKEND ?? 'tesseract').toLowerCase();
  if (value === 'liteparse' || value === 'ocria-nano' || value === 'ocria_nano') {
    return value === 'liteparse' ? 'liteparse' : 'ocria-nano';
  }
  return 'tesseract';
}

function defaultProvider(): OcrProvider {
  switch (selectedBackend()) {
    case 'liteparse':
      return new LiteParseOcr();
    case 'ocria-nano':
      return new LiteParseOcr({ backend: 'ocria-nano' });
    default:
      return new TesseractOcr();
  }
}

let active: OcrProvider = defaultProvider();

export function setOcrProvider(provider: OcrProvider): void {
  active = provider;
}

export function ocrProvider(): OcrProvider {
  return active;
}

export function ocrEnabled(): boolean {
  return ENABLED;
}

export function pdfNeedsOcr(text: string, pageCount: number): boolean {
  return ENABLED && text.trim().length < PDF_MIN_CHARS * Math.max(1, pageCount);
}

/** Per-page decision from pdf.js's pageChars meta (a page below the threshold needs OCR). */
export function pageNeedsOcr(chars: number, threshold = PDF_MIN_CHARS): boolean {
  return ENABLED && (!Number.isFinite(chars) || chars < threshold);
}

export function ocrDecisionForPages(pageChars: number[], threshold = PDF_MIN_CHARS): boolean[] {
  return pageChars.map((chars) => pageNeedsOcr(chars, threshold));
}

/** Document-level decision from pageChars, falling back to the average text heuristic. */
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

function safeExtension(extension: string): string {
  const ext = extension.toLowerCase().replace(/^\./, '');
  if (!/^[a-z0-9]{1,5}$/.test(ext) || !IMAGE_EXTENSIONS.has(ext)) {
    throw new Error(`Unsupported image extension: ${extension}`);
  }
  return ext;
}

export async function ocrImage(buffer: Buffer, extension: string): Promise<string> {
  // Tesseract enforces its own timeout; the outer grace period catches providers that don't.
  return withTimeout(
    active.ocrImage(buffer, safeExtension(extension)),
    TIMEOUT_MS + 5_000,
    'ocrImage',
  );
}

export async function ocrPdf(buffer: Buffer): Promise<{ text: string; pageCount: number }> {
  return withTimeout(active.ocrPdf(buffer), TIMEOUT_MS + 5_000, 'ocrPdf');
}

/** Rich document OCR: markdown-capable providers get the format request. */
export async function ocrDocument(
  buffer: Buffer,
  options: { markdown?: boolean } = {},
): Promise<OcrDocumentResult> {
  if (active.ocrDocument) {
    return withTimeout(
      active.ocrDocument(buffer, options),
      TIMEOUT_MS + 5_000,
      'ocrDocument',
    );
  }
  const { text, pageCount } = await ocrPdf(buffer);
  return { text, pageCount, meta: { markdown: false } };
}
