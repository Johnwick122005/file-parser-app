/** Schema-guided extraction: small local LLM -> JSON -> Zod validation. */
import { z } from 'zod';
import { ollamaChat } from './ollama.js';

const ENABLED = (process.env.LLM_EXTRACT_ENABLED ?? 'true').toLowerCase() !== 'false';
const MAX_CHARS = Number(process.env.EXTRACT_MAX_CHARS ?? 6000);

const ExtractionSchema = z.object({
  full_name: z.string().nullish(),
  email: z.string().nullish(),
  phone: z.string().nullish(),
  amount: z.number().nullish(),
  date: z.string().nullish(),
  company: z.string().nullish(),
  invoice_number: z.union([z.string(), z.number()]).nullish()
    .transform((v) => (v === null || v === undefined ? null : String(v))),
});

export type ExtractedRecord = Record<string, unknown>;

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
  const cleaned = raw.replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '').trim();
  const json = JSON.parse(cleaned) as unknown;
  const parsed = ExtractionSchema.safeParse(json);
  if (!parsed.success) return null;

  const record: ExtractedRecord = {};
  for (const [key, value] of Object.entries(parsed.data)) {
    if (value !== null && value !== undefined && value !== '') record[key] = value;
  }

  // Small models sometimes invent dates. Only keep a date that appears in the source text.
  const date = record.date;
  if (typeof date === 'string' && date.length >= 10 && !text.includes(date.slice(0, 10))) {
    delete record.date;
  }

  return Object.keys(record).length > 0 ? record : null;
}
