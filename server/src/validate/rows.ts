import { z } from 'zod';
import type { FieldRule } from '../normalize/rules.js';

export interface RowIssue {
  field: string;
  message: string;
}

export interface ValidationResult {
  valid: boolean;
  issues: RowIssue[];
}

const EMAIL = /^[^@\s]+@[^@\s]+\.[^@\s]+$/;

type AnySchema = z.ZodType;

function isEmpty(value: unknown): boolean {
  return value === null || value === undefined || value === '';
}

/** The value-level Zod schema for a rule. Empty values are handled by the field wrapper. */
function valueSchema(rule: FieldRule): AnySchema {
  switch (rule.type) {
    case 'email':
      return z.string().regex(EMAIL, { message: 'invalid email' });
    case 'number':
      // coerceRow intentionally leaves NaN for bad numbers; Zod must quarantine it.
      return z.custom<number>(
        (value) => typeof value === 'number' && Number.isFinite(value),
        { message: 'invalid number' },
      );
    case 'date':
      return z.string().refine((value) => !Number.isNaN(new Date(value).getTime()), {
        message: 'invalid date',
      });
    case 'enum':
      return z.string().refine((value) => rule.values.includes(value), {
        message: `not in [${rule.values.join(', ')}]`,
      });
    case 'phone':
      return z.string().refine((value) => value.replace(/[^\d]/g, '').length >= 7, {
        message: 'invalid phone',
      });
    case 'string':
      return rule.max
        ? z.string().max(rule.max, { message: `exceeds max length ${rule.max}` })
        : z.string();
    case 'boolean':
      return z.boolean({ message: 'invalid boolean' });
  }
}

/** Compiles per-field validators once per ruleset so large files avoid per-row schema rebuilds. */
function compileFieldSchemas(rules: Record<string, FieldRule>): Map<string, { schema: AnySchema; required: boolean }> {
  const map = new Map<string, { schema: AnySchema; required: boolean }>();
  for (const [field, rule] of Object.entries(rules)) {
    const required = 'required' in rule && rule.required === true;
    map.set(field, { schema: valueSchema(rule), required });
  }
  return map;
}

function validateWithCompiled(
  row: Record<string, unknown>,
  compiled: Map<string, { schema: AnySchema; required: boolean }>,
): ValidationResult {
  const issues: RowIssue[] = [];

  for (const [field, { schema, required }] of compiled) {
    if (!(field in row)) continue;
    const value = row[field];
    if (isEmpty(value)) {
      if (required) issues.push({ field, message: 'required field is empty' });
      continue;
    }
    const parsed = schema.safeParse(value);
    if (!parsed.success) {
      for (const issue of parsed.error.issues) {
        issues.push({ field, message: issue.message });
      }
    }
  }

  if (Object.values(row).every(isEmpty)) {
    issues.push({ field: '_row', message: 'all values are empty' });
  }

  return issues.length === 0 ? { valid: true, issues: [] } : { valid: false, issues };
}

/** Validates a single coerced row. Rows with issues are quarantined, not silently kept. */
export function validateRow(
  row: Record<string, unknown>,
  rules: Record<string, FieldRule>,
): ValidationResult {
  return validateWithCompiled(row, compileFieldSchemas(rules));
}

export function validateRows(
  rows: Record<string, unknown>[],
  rules: Record<string, FieldRule>,
  rowNumbers?: number[],
): {
  valid: Record<string, unknown>[];
  validRowNumbers: number[];
  quarantined: { row: Record<string, unknown>; issues: RowIssue[]; rowNumber: number }[];
} {
  const compiled = compileFieldSchemas(rules);
  const valid: Record<string, unknown>[] = [];
  const validRowNumbers: number[] = [];
  const quarantined: { row: Record<string, unknown>; issues: RowIssue[]; rowNumber: number }[] = [];

  for (let i = 0; i < rows.length; i++) {
    const row = rows[i];
    const rowNumber = rowNumbers?.[i] ?? i + 1;
    const result = validateWithCompiled(row, compiled);
    if (result.valid) {
      valid.push(row);
      validRowNumbers.push(rowNumber);
    } else {
      quarantined.push({ row, issues: result.issues, rowNumber });
    }
  }
  return { valid, validRowNumbers, quarantined };
}
