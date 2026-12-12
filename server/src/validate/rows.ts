import { z } from 'zod/v4';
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

type AnySchema = z.ZodTypeAny;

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
      return z.boolean();
  }
}

/** Wraps the value schema so required/empty handling produces the legacy messages. */
function fieldSchema(rule: FieldRule, required: boolean): AnySchema {
  const base = valueSchema(rule);
  return z.any().superRefine((value, ctx) => {
    if (isEmpty(value)) {
      if (required) ctx.addIssue({ code: 'custom', message: 'required field is empty' });
      return;
    }
    const parsed = base.safeParse(value);
    if (!parsed.success) {
      for (const issue of parsed.error.issues) {
        ctx.addIssue({ code: 'custom', message: issue.message, path: issue.path });
      }
    }
  });
}

/** Maps Zod issues onto the stable RowIssue[] shape used by the pipeline/API. */
function issuesFrom(error: z.ZodError): RowIssue[] {
  return error.issues.map((issue) => ({
    field: issue.path.length > 0 ? String(issue.path[0]) : '_row',
    message: issue.message,
  }));
}

/** Validates a coerced row. Rows with issues are quarantined, not silently kept. */
export function validateRow(
  row: Record<string, unknown>,
  rules: Record<string, FieldRule>,
): ValidationResult {
  const fields: Record<string, AnySchema> = {};
  for (const [field, rule] of Object.entries(rules)) {
    // Rules for fields not present in the row are not validated (unchanged behavior).
    if (!(field in row)) continue;
    const required = 'required' in rule && rule.required === true;
    fields[field] = fieldSchema(rule, required);
  }

  const schema = z.object(fields).superRefine((_parsed, ctx) => {
    if (Object.values(row).every(isEmpty)) {
      ctx.addIssue({ code: 'custom', path: ['_row'], message: 'all values are empty' });
    }
  });

  const result = schema.safeParse(row);
  if (result.success) return { valid: true, issues: [] };
  return { valid: false, issues: issuesFrom(result.error) };
}

export function validateRows(
  rows: Record<string, unknown>[],
  rules: Record<string, FieldRule>,
): { valid: Record<string, unknown>[]; quarantined: { row: Record<string, unknown>; issues: RowIssue[] }[] } {
  const valid: Record<string, unknown>[] = [];
  const quarantined: { row: Record<string, unknown>; issues: RowIssue[] }[] = [];
  for (const row of rows) {
    const result = validateRow(row, rules);
    if (result.valid) valid.push(row);
    else quarantined.push({ row, issues: result.issues });
  }
  return { valid, quarantined };
}
