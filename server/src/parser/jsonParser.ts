import { z } from 'zod';
import type { ParsedResult } from './index.js';

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function parseJson(buffer: Buffer): ParsedResult {
  const raw = JSON.parse(buffer.toString('utf8'));
  const schema = z.union([
    z.array(z.record(z.string(), z.unknown())),
    z.record(z.string(), z.unknown()),
  ]);
  const data = schema.parse(raw);

  if (Array.isArray(data)) {
    return { kind: 'records', rows: data as Record<string, unknown>[] };
  }

  // Only unwrap a property that is a non-empty array of plain objects (never primitive arrays like tags: string[]).
  const recordArrayProp = Object.values(data).find(
    (v): v is Record<string, unknown>[] =>
      Array.isArray(v) && v.length > 0 && v.every(isPlainRecord),
  );
  if (recordArrayProp) {
    return { kind: 'records', rows: recordArrayProp };
  }

  return { kind: 'records', rows: [data as Record<string, unknown>] };
}
