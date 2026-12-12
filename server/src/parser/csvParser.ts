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

/**
 * Parse CSV/TSV bytes into records. Malformed records are skipped (not fatal) and
 * reported through `skipped` so callers can surface them instead of losing data silently.
 */
export async function parseCsv(
  buffer: Buffer,
  options: CsvParseOptions = {},
): Promise<CsvParseResult> {
  const encoding = (process.env.CSV_ENCODING || 'utf8') as BufferEncoding;
  const configuredMax = Number(process.env.CSV_MAX_RECORD_SIZE ?? 0);
  const maxRecordSize = Number.isFinite(configuredMax) && configuredMax > 0
    ? Math.floor(configuredMax)
    : 0;
  const skipped: CsvSkippedRow[] = [];

  return new Promise<CsvParseResult>((resolve, reject) => {
    parse(
      buffer,
      {
        columns: true,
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
