import mammoth from 'mammoth';
import type { ParsedResult } from './index.js';

const DEFAULT_TIMEOUT_MS = 30_000;

function getDocxTimeoutMs(): number {
  const raw = Number(process.env.DOCX_TIMEOUT_MS ?? DEFAULT_TIMEOUT_MS);
  return Number.isFinite(raw) && raw > 0 ? raw : DEFAULT_TIMEOUT_MS;
}

export async function parseDocx(buffer: Buffer): Promise<ParsedResult> {
  const timeoutMs = getDocxTimeoutMs();
  let timer: ReturnType<typeof setTimeout> | undefined;

  const work = mammoth.extractRawText({ buffer });
  const timeout = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => reject(new Error(`DOCX parse timed out after ${timeoutMs}ms`)), timeoutMs);
  });

  try {
    const { value: text } = await Promise.race([work, timeout]);
    return { kind: 'document', text };
  } finally {
    if (timer) clearTimeout(timer);
  }
}
