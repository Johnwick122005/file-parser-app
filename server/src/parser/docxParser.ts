import mammoth from 'mammoth';
import type { ParsedResult } from './index.js';

export async function parseDocx(buffer: Buffer): Promise<ParsedResult> {
  const { value: text } = await mammoth.extractRawText({ buffer });
  return { kind: 'document', text };
}
