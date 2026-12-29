/** Schema-guided extraction: small local LLM -> JSON -> Zod validation. */
import { z } from 'zod';
import { ollamaChat } from './ollama.js';

const ENABLED = (process.env.LLM_EXTRACT_ENABLED ?? 'true').toLowerCase() !== 'false';
const rawMaxChars = Number(process.env.EXTRACT_MAX_CHARS ?? 24_000);
const MAX_CHARS = Number.isFinite(rawMaxChars) && rawMaxChars > 0 ? Math.trunc(rawMaxChars) : 24_000;

const ExtractionSchema = z.object({
  full_name: z.string().nullish(),
  email: z.string().nullish(),
  phone: z.string().nullish(),
  amount: z
    .union([z.number(), z.string()])
    .nullish()
    .transform((v) => {
      if (v === null || v === undefined || v === '') return null;
      if (typeof v === 'number') return Number.isFinite(v) ? v : null;
      const cleaned = v.trim().replace(/[$€£₹,\s]/g, '');
      if (cleaned === '') return null;
      const n = Number(cleaned);
      return Number.isFinite(n) ? n : null;
    }),
  date: z.string().nullish(),
  company: z.string().nullish(),
  invoice_number: z
    .union([z.string(), z.number()])
    .nullish()
    .transform((v) => (v === null || v === undefined ? null : String(v))),
});

export type ExtractedRecord = Record<string, unknown>;

/** Extracts the first JSON object from an LLM response (tolerates code fences or stray prose). */
function parseJsonObject(raw: string): unknown {
  const cleaned = raw.replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '').trim();
  try {
    return JSON.parse(cleaned);
  } catch {
    const start = cleaned.indexOf('{');
    const end = cleaned.lastIndexOf('}');
    if (start !== -1 && end > start) {
      return JSON.parse(cleaned.slice(start, end + 1));
    }
    throw new Error('LLM output did not contain a valid JSON object');
  }
}

/** Verifies a YYYY-MM-DD date has grounding in the source text (even if reformatted from MM/DD/YYYY or "18 Nov 2026"). */
function dateGroundedInText(isoDate: string, text: string): boolean {
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(isoDate.trim());
  if (!m) return text.includes(isoDate.trim());
  const [, year, month, day] = m;
  if (text.includes(`${year}-${month}-${day}`)) return true;
  // Require the 4-digit year and the day number (with or without leading zero) to appear in the source text.
  const dayNoZero = String(Number(day));
  const dayRegex = new RegExp(`(?<!\\d)0?${dayNoZero}(?!\\d)`);
  return text.includes(year) && dayRegex.test(text);
}

export async function extractStructured(text: string): Promise<ExtractedRecord | null> {
  if (!ENABLED || !text.trim()) return null;

  const prompt = `You extract structured data from documents. Return ONE JSON object with exactly
these keys: full_name, email, phone, amount, date, company, invoice_number.
Rules: amount is a number without currency symbols; date is YYYY-MM-DD. Never invent or guess
values — if a field is not explicitly present in the document, use null.
Return ONLY the JSON object — no prose, no markdown, no code fences.

Example document: "INVOICE 1024 TOTAL 1250.75 ACME CORP"
Example output: {"full_name":null,"email":null,"phone":null,"amount":1250.75,"date":null,"company":"ACME CORP","invoice_number":"1024"}

Document:
${text.slice(0, MAX_CHARS)}`;

  const raw = await ollamaChat([
    { role: 'system', content: 'You are a strict JSON extractor. Never include commentary.' },
    { role: 'user', content: prompt },
  ]);
  const json = parseJsonObject(raw);
  const parsed = ExtractionSchema.safeParse(json);
  if (!parsed.success) return null;

  const record: ExtractedRecord = {};
  for (const [key, value] of Object.entries(parsed.data)) {
    if (value !== null && value !== undefined && value !== '') record[key] = value;
  }

  // Small models sometimes invent dates. Only keep a date grounded in the source text.
  const date = record.date;
  if (typeof date === 'string' && !dateGroundedInText(date, text)) {
    delete record.date;
  }

  return Object.keys(record).length > 0 ? record : null;
}
