import { z } from 'zod';
import type { ParsedResult } from './index.js';

export function parseJson(buffer: Buffer): ParsedResult {
  const raw = JSON.parse(buffer.toString('utf8'));
  const schema = z.union([
    z.array(z.record(z.string(), z.unknown())),
    z.record(z.string(), z.unknown()),
  ]);
  const data = schema.parse(raw);

  // A bare object is treated as a one-row record set; if it has an array property, use that.
  if (Array.isArray(data)) return { kind: 'records', rows: data as Record<string, unknown>[] };
  const arrayProp = Object.values(data).find((v) => Array.isArray(v));
  if (arrayProp) return { kind: 'records', rows: arrayProp as Record<string, unknown>[] };
  return { kind: 'records', rows: [data as Record<string, unknown>] };
}
