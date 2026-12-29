import { normalizeHeaders } from './records.js';
import { coerceRow, inferRules, type FieldRule } from './rules.js';

export interface NormalizeOptions {
  /** Drop rows where every value is null/empty. Default true. */
  dropEmptyRows?: boolean;
  /** Drop duplicate rows based on their normalized content. Default true. */
  dedupe?: boolean;
  /** Trim and lowercase snake_case all keys. Default true. */
  snakeCaseKeys?: boolean;
  /** Infer coercion rules from the headers. Default true. */
  inferRules?: boolean;
  /** Explicit per-field coercion rules (these override inferred rules). */
  rules?: Record<string, FieldRule>;
}

export interface NormalizeResult {
  rows: Record<string, unknown>[];
  rowNumbers: number[];
  dropped: number;
  rules: Record<string, FieldRule>;
}

/** Canonical JSON key for exact dedupe: recursively sorts keys and distinguishes NaN from null. */
function canonicalKey(value: unknown): string {
  if (typeof value === 'number' && Number.isNaN(value)) return '"__NaN__"';
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonicalKey).join(',')}]`;
  const entries = Object.entries(value as Record<string, unknown>).sort(([a], [b]) =>
    a.localeCompare(b),
  );
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonicalKey(v)}`).join(',')}}`;
}

export function normalizeRows(
  raw: Record<string, unknown>[],
  options: NormalizeOptions = {},
): NormalizeResult {
  const {
    dropEmptyRows = true,
    dedupe = true,
    snakeCaseKeys = true,
    inferRules: doInfer = true,
    rules: explicitRules = {},
  } = options;

  const headerRows = raw.map((r) => normalizeHeaders(r, snakeCaseKeys));
  // Decide emptiness BEFORE coercion: coercion can turn an empty cell into a default or null.
  const emptyBefore = headerRows.map((row) =>
    Object.values(row).every(
      (v) => v === null || v === undefined || (typeof v === 'string' && v.trim() === ''),
    ),
  );
  const rules = doInfer ? inferRules(headerRows, explicitRules) : explicitRules;

  let indexed = headerRows.map((r, i) => ({
    row: coerceRow(r, rules),
    rowNumber: i + 1,
    empty: emptyBefore[i],
  }));

  if (dropEmptyRows) {
    indexed = indexed.filter((item) => !item.empty);
  }

  let dropped = raw.length - indexed.length;

  if (dedupe) {
    const beforeDedupe = indexed.length;
    const seen = new Set<string>();
    indexed = indexed.filter((item) => {
      const key = canonicalKey(item.row);
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    });
    dropped += beforeDedupe - indexed.length;
  }

  return {
    rows: indexed.map((item) => item.row),
    rowNumbers: indexed.map((item) => item.rowNumber),
    dropped,
    rules,
  };
}
