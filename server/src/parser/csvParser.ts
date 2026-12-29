import { parse } from 'csv-parse';

/** A record that csv-parse skipped, with the 1-based line and the reason why. */
export interface CsvSkippedRow {
  line: number;
  reason: string;
}

export interface CsvParseResult {
  rows: Record<string, unknown>[];
  skipped: CsvSkippedRow[];
}

export interface CsvParseOptions {
  /** Field separator. Defaults to ','; pass '\t' for TSV. */
  delimiter?: string;
}

function resolveEncoding(raw: string | undefined): BufferEncoding {
  const candidate = (raw ?? 'utf8').trim();
  return Buffer.isEncoding(candidate) ? (candidate as BufferEncoding) : 'utf8';
}

function deduplicateHeaders(headers: string[]): string[] {
  const seen = new Map<string, number>();
  return headers.map((raw, i) => {
    const base = String(raw ?? '').trim() || `column_${i + 1}`;
    const count = seen.get(base) ?? 0;
    seen.set(base, count + 1);
    return count === 0 ? base : `${base}_${count + 1}`;
  });
}

/**
 * Parse CSV/TSV bytes into records. Malformed records are skipped (not fatal) and
 * reported through `skipped` so callers can surface them instead of losing data silently.
 */
export async function parseCsv(
  buffer: Buffer,
  options: CsvParseOptions = {},
): Promise<CsvParseResult> {
  const encoding = resolveEncoding(process.env.CSV_ENCODING);
  const configuredMax = Number(process.env.CSV_MAX_RECORD_SIZE ?? 0);
  const maxRecordSize = Number.isFinite(configuredMax) && configuredMax > 0
    ? Math.floor(configuredMax)
    : 0;
  const skipped: CsvSkippedRow[] = [];

  return new Promise<CsvParseResult>((resolve, reject) => {
    parse(
      buffer,
      {
        columns: (header: string[]) => deduplicateHeaders(header),
        skip_empty_lines: true,
        trim: true,
        bom: true,
        encoding,
        delimiter: options.delimiter ?? ',',
        skip_records_with_error: true,
        ...(maxRecordSize > 0 ? { max_record_size: maxRecordSize } : {}),
        on_skip: (err, raw) => {
          const fromError = Number(err?.lines);
          skipped.push({
            line: Number.isFinite(fromError) && fromError > 0 ? fromError : 0,
            reason: err?.message ?? `Malformed record: ${String(raw).slice(0, 120)}`,
          });
        },
      },
      (err, rows) => {
        if (err) return reject(err);
        resolve({ rows: rows as Record<string, unknown>[], skipped });
      },
    );
  });
}
