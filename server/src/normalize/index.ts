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
  dropped: number;
  rules: Record<string, FieldRule>;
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
  // Decide emptiness BEFORE coercion: coercion can turn an empty cell into `false` or `null`.
  const emptyBefore = headerRows.map((row) =>
    Object.values(row).every((v) => v === null || v === undefined || v === ''),
  );
  const rules = doInfer ? inferRules(headerRows, explicitRules) : explicitRules;
  let rows = headerRows.map((r) => coerceRow(r, rules));

  if (dropEmptyRows) {
    rows = rows.filter((_, i) => !emptyBefore[i]);
  }

  let dropped = raw.length - rows.length;

  if (dedupe) {
    const beforeDedupe = rows.length;
    const seen = new Set<string>();
    rows = rows.filter((r) => {
      // Sort keys so rows with identical values in a different order still dedupe.
      const key = JSON.stringify(
        Object.fromEntries(Object.entries(r).sort(([a], [b]) => a.localeCompare(b))),
      );
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    });
    dropped += beforeDedupe - rows.length;
  }

  return { rows, dropped, rules };
}
