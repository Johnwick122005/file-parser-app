import type { ParsedResult } from './index.js';

export function parseText(buffer: Buffer): ParsedResult {
  return { kind: 'document', text: buffer.toString('utf8') };
}
