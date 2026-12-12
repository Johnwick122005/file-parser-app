import { z } from 'zod/v4';

export type FieldRule =
  | { type: 'string'; required?: boolean; max?: number; default?: string }
  | { type: 'number'; required?: boolean; default?: number }
  | { type: 'boolean' }
  | { type: 'date'; outputFormat?: 'iso' }
  | { type: 'enum'; values: readonly string[]; default?: string }
  | { type: 'email' }
  | { type: 'phone'; country?: string };

// Small Zod coercion/transform helpers. They only normalize values that are
// already present in the row; rule keys are never injected.
const asText = z.coerce.string();
const asBool = z.union([z.boolean(), z.number(), z.string()]).transform((value) => {
  if (typeof value === 'string') {
    return ['1', 'true', 't', 'yes', 'y'].includes(value.trim().toLowerCase());
  }
  return typeof value === 'number' ? value === 1 : value;
});

function coerceNumber(value: unknown, fallback: number | undefined): number {
  const raw = typeof value === 'number'
    ? value
    : String(value).trim().replace(/[$,\s]/g, '');
  const parsed = z.coerce.number().safeParse(raw);
  // Keep NaN so validateRows can quarantine a genuinely bad number.
  return parsed.success ? parsed.data : (fallback ?? NaN);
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
        if (value === null || value === undefined || String(value).trim() === '') {
          out[field] = rule.default ?? null;
          break;
        }
        out[field] = coerceNumber(value, rule.default);
        break;
      }
      case 'boolean': {
        const parsed = asBool.safeParse(value);
        out[field] = parsed.success ? parsed.data : false;
        break;
      }
      case 'date': {
        const parsed = z.coerce.date().safeParse(value);
        out[field] = parsed.success ? parsed.data.toISOString() : null;
        break;
      }
      case 'string': {
        let s = value === null || value === undefined ? '' : asText.parse(value).trim();
        if (rule.max) s = s.slice(0, rule.max);
        out[field] = s === '' ? (rule.default ?? null) : s;
        break;
      }
      case 'enum': {
        const s = asText.parse(value ?? '').trim().toLowerCase();
        out[field] = rule.values.find((v) => v.toLowerCase() === s) ?? rule.default ?? null;
        break;
      }
      case 'email': {
        // Do not silently null invalid emails — validateRows quarantines them.
        out[field] = z.string().trim().toLowerCase().parse(String(value ?? ''));
        break;
      }
      case 'phone': {
        const digits = asText.parse(String(value ?? '')).replace(/[^\d+]/g, '');
        out[field] = digits.length >= 7 ? digits : null;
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
