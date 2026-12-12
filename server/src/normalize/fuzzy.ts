/** Cosine-based fuzzy dedupe against earlier rows and already-stored vectors. */
import { nearDuplicateExists } from '../db.js';

export interface FuzzyOptions {
  threshold?: number;
  checkDb?: boolean;
}

/** Cosine similarity — pgvector's <=> operator normalizes too, so in-batch and
 *  database comparisons must use the same metric. */
function cosine(a: number[], b: number[]): number {
  let dot = 0;
  let normA = 0;
  let normB = 0;
  const length = Math.min(a.length, b.length);
  for (let i = 0; i < length; i++) {
    dot += a[i] * b[i];
    normA += a[i] * a[i];
    normB += b[i] * b[i];
  }
  const denominator = Math.sqrt(normA) * Math.sqrt(normB);
  return denominator === 0 ? 0 : dot / denominator;
}

/** Returns a keep/drop flag for each embedding, in input order. */
export async function fuzzyDedupe(
  embeddings: number[][],
  options: FuzzyOptions = {},
): Promise<boolean[]> {
  const threshold = options.threshold ?? Number(process.env.FUZZY_DEDUPE_THRESHOLD ?? 0.98);
  const kept: number[][] = [];
  const flags: boolean[] = [];

  for (const vector of embeddings) {
    let duplicate = kept.some((other) => cosine(other, vector) >= threshold);
    if (!duplicate && options.checkDb && vector.length > 0) {
      try {
        duplicate = await nearDuplicateExists(vector, threshold);
      } catch (err) {
        console.warn('[fuzzy] database duplicate check failed:', err);
        duplicate = false;
      }
    }
    flags.push(!duplicate);
    if (!duplicate) kept.push(vector);
  }
  return flags;
}
