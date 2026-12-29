import { z } from 'zod';

export type FieldRule =
  | { type: 'string'; required?: boolean; max?: number; default?: string }
  | { type: 'number'; required?: boolean; default?: number }
  | { type: 'boolean'; required?: boolean }
  | { type: 'date'; required?: boolean; outputFormat?: 'iso' }
  | { type: 'enum'; required?: boolean; values: readonly string[]; default?: string }
  | { type: 'email'; required?: boolean }
  | { type: 'phone'; required?: boolean; country?: string };

const asText = z.coerce.string();

const TRUE_STRINGS = new Set(['1', 'true', 't', 'yes', 'y']);
const FALSE_STRINGS = new Set(['0', 'false', 'f', 'no', 'n']);

function isBlank(value: unknown): boolean {
  return value === null || value === undefined || (typeof value === 'string' && value.trim() === '');
}

function coerceNumber(value: unknown, fallback: number | undefined): number {
  if (typeof value === 'number') {
    return Number.isFinite(value) ? value : (fallback ?? NaN);
  }
  const raw = String(value).trim().replace(/[$€£₹,\s]/g, '');
  // Guard against currency-only strings like "$" stripping to "", which Number("") turns into 0.
  if (raw === '') return fallback ?? NaN;
  const parsed = Number(raw);
  // Keep NaN so validateRows can quarantine genuinely invalid numbers.
  return Number.isFinite(parsed) ? parsed : (fallback ?? NaN);
}

function coerceBoolean(value: unknown): unknown {
  if (isBlank(value)) return null;
  if (typeof value === 'boolean') return value;
  if (typeof value === 'number') {
    if (value === 1) return true;
    if (value === 0) return false;
    return value;
  }
  if (typeof value === 'string') {
    const s = value.trim().toLowerCase();
    if (TRUE_STRINGS.has(s)) return true;
    if (FALSE_STRINGS.has(s)) return false;
    // Preserve unrecognized strings so validateRows quarantines them instead of silently turning into false.
    return value.trim();
  }
  return value;
}

function coerceDate(value: unknown): unknown {
  // Never pass null/empty into Date coercion (new Date(null) === 1970-01-01T00:00:00.000Z).
  if (isBlank(value)) return null;
  if (value instanceof Date) {
    return Number.isNaN(value.getTime()) ? String(value) : value.toISOString();
  }
  const parsed = z.coerce.date().safeParse(value);
  if (parsed.success && !Number.isNaN(parsed.data.getTime())) {
    return parsed.data.toISOString();
  }
  // Keep invalid non-empty date values so validateRows quarantines them.
  return typeof value === 'string' ? value.trim() : String(value);
}

/** Coerces only fields that actually exist in the row — never injects rule keys. */
export function coerceRow(
  row: Record<string, unknown>,
  rules: Record<string, FieldRule>,
): Record<string, unknown> {
  const out: Record<string, unknown> = { ...row };

  for (const [field, rule] of Object.entries(rules)) {
    if (!(field in out)) continue;
    const value = out[field];
    switch (rule.type) {
      case 'number': {
        if (isBlank(value)) {
          out[field] = rule.default ?? null;
          break;
        }
        out[field] = coerceNumber(value, rule.default);
        break;
      }
      case 'boolean': {
        out[field] = coerceBoolean(value);
        break;
      }
      case 'date': {
        out[field] = coerceDate(value);
        break;
      }
      case 'string': {
        let s = value === null || value === undefined ? '' : asText.parse(value).trim();
        if (rule.max) s = s.slice(0, rule.max);
        out[field] = s === '' ? (rule.default ?? null) : s;
        break;
      }
      case 'enum': {
        if (isBlank(value)) {
          out[field] = rule.default ?? null;
          break;
        }
        const s = asText.parse(value).trim();
        const matched = rule.values.find((v) => v.toLowerCase() === s.toLowerCase());
        out[field] = matched ?? rule.default ?? s;
        break;
      }
      case 'email': {
        if (isBlank(value)) {
          out[field] = null;
          break;
        }
        // Do not silently null invalid emails — validateRows quarantines them.
        out[field] = String(value).trim().toLowerCase();
        break;
      }
      case 'phone': {
        if (isBlank(value)) {
          out[field] = null;
          break;
        }
        const raw = String(value).trim();
        const digits = raw.replace(/[^\d+]/g, '');
        // Preserve invalid non-empty phone strings so validateRows quarantines them.
        out[field] = digits.replace(/[^\d]/g, '').length >= 7 ? digits : raw;
        break;
      }
    }
  }
  return out;
}

function inferField(key: string): FieldRule | null {
  if (/e-?mail/i.test(key)) return { type: 'email' };
  if (/phone|mobile|tel/i.test(key)) return { type: 'phone' };
  if (/(^|_)(date|time)(_|$)|_at$/i.test(key)) return { type: 'date' };
  if (/^(is_|has_|active$|enabled$)/i.test(key)) return { type: 'boolean' };
  if (/(amount|price|total|quantity|qty|count|salary|cost|balance)/i.test(key)) {
    return { type: 'number' };
  }
  return null;
}

/** Infers coercion rules from the headers of the uploaded data; explicit rules win. */
export function inferRules(
  rows: Record<string, unknown>[],
  overrides: Record<string, FieldRule> = {},
): Record<string, FieldRule> {
  const rules: Record<string, FieldRule> = { ...overrides };
  for (const row of rows) {
    for (const key of Object.keys(row)) {
      if (rules[key]) continue;
      const inferred = inferField(key);
      if (inferred) rules[key] = inferred;
    }
  }
  return rules;
}
