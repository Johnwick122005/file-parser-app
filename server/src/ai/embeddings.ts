/** Embeddings served by the local Ollama model (default: nomic-embed-text). */
import { EMBED_MODEL, ollamaEmbed } from './ollama.js';

const DIM = Number(process.env.EMBEDDING_DIM ?? 768);
const BATCH_SIZE = 16;
const MAX_CHARS = 8000;

export function embeddingDimension(): number {
  return DIM;
}

export function embeddingModel(): string {
  return EMBED_MODEL;
}

/** Returns normalized embeddings, one per input text. */
export async function embed(texts: string[]): Promise<number[][]> {
  if (texts.length === 0) return [];
  const all: number[][] = [];

  for (let start = 0; start < texts.length; start += BATCH_SIZE) {
    const batch = texts.slice(start, start + BATCH_SIZE).map((t) => t.slice(0, MAX_CHARS));
    const vectors = await ollamaEmbed(batch);
    for (const vector of vectors) {
      if (vector.length !== DIM) {
        throw new Error(`Embedding model produced ${vector.length} dimensions; expected ${DIM}`);
      }
      all.push(vector);
    }
  }
  return all;
}

export async function embedOne(text: string): Promise<number[]> {
  return (await embed([text]))[0];
}

/** pgvector literal, e.g. "[0.1,0.2,...]" */
export function toVector(values: number[]): string {
  return `[${values.join(',')}]`;
}
