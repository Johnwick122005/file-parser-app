/** Cosine-based fuzzy dedupe against earlier rows and already-stored vectors. */
import { nearDuplicateExists } from '../db.js';

export interface FuzzyOptions {
  threshold?: number;
  checkDb?: boolean;
}

/** Normalizes a vector to unit L2 norm so cosine similarity reduces to a dot product. */
function normalizeVector(v: number[]): Float32Array | null {
  let normSq = 0;
  for (let i = 0; i < v.length; i++) normSq += v[i] * v[i];
  if (normSq === 0 || !Number.isFinite(normSq)) return null;
  const inv = 1 / Math.sqrt(normSq);
  const out = new Float32Array(v.length);
  for (let i = 0; i < v.length; i++) out[i] = v[i] * inv;
  return out;
}

function dotUnit(a: Float32Array, b: Float32Array): number {
  const len = Math.min(a.length, b.length);
  let sum = 0;
  for (let i = 0; i < len; i++) sum += a[i] * b[i];
  return sum;
}

function resolveThreshold(override?: number): number {
  const raw = override ?? Number(process.env.FUZZY_DEDUPE_THRESHOLD ?? 0.99);
  return Number.isFinite(raw) && raw > 0 && raw <= 1 ? raw : 0.99;
}

const DB_CHECK_BATCH = 16;

/** Returns a keep/drop flag for each embedding, in input order. */
export async function fuzzyDedupe(
  embeddings: number[][],
  options: FuzzyOptions = {},
): Promise<boolean[]> {
  const threshold = resolveThreshold(options.threshold);
  const kept: Float32Array[] = [];
  const flags: boolean[] = new Array<boolean>(embeddings.length).fill(true);

  // Step 1: In-batch near-duplicate filtering with periodic event-loop yields.
  const survivors: number[] = [];
  for (let i = 0; i < embeddings.length; i++) {
    if (i > 0 && i % 64 === 0) {
      await new Promise<void>((resolve) => setImmediate(resolve));
    }
    const unit = normalizeVector(embeddings[i]);
    if (!unit) continue;
    let duplicate = false;
    for (let j = 0; j < kept.length; j++) {
      if (dotUnit(kept[j], unit) >= threshold) {
        duplicate = true;
        break;
      }
    }
    if (duplicate) {
      flags[i] = false;
    } else {
      kept.push(unit);
      survivors.push(i);
    }
  }

  // Step 2: Check surviving rows against PostgreSQL HNSW index in bounded parallel batches.
  if (options.checkDb && survivors.length > 0) {
    for (let start = 0; start < survivors.length; start += DB_CHECK_BATCH) {
      const batch = survivors.slice(start, start + DB_CHECK_BATCH);
      const existsFlags = await Promise.all(
        batch.map(async (idx) => {
          const vector = embeddings[idx];
          if (!vector || vector.length === 0) return false;
          try {
            return await nearDuplicateExists(vector, threshold);
          } catch (err) {
            console.warn('[fuzzy] database duplicate check failed:', err);
            return false;
          }
        }),
      );
      for (let j = 0; j < batch.length; j++) {
        if (existsFlags[j]) flags[batch[j]] = false;
      }
    }
  }

  return flags;
}
