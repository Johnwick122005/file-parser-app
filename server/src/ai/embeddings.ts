/** Embeddings served by the local Ollama model (default: nomic-embed-text). */
import { EMBED_MODEL, ollamaEmbed } from './ollama.js';

const rawDim = Number(process.env.EMBEDDING_DIM ?? 768);
const DIM = Number.isFinite(rawDim) && rawDim > 0 ? Math.trunc(rawDim) : 768;
const BATCH_SIZE = 32;
const DOC_CHUNK_CHARS = 1600;
const DOC_CHUNK_OVERLAP = 200;
const MAX_SINGLE_EMBED_CHARS = 6000;

export function embeddingDimension(): number {
  return DIM;
}

export function embeddingModel(): string {
  return EMBED_MODEL;
}

export interface TextChunk {
  chunkIndex: number;
  pageNumber: number | null;
  content: string;
}

export interface EmbeddedChunk extends TextChunk {
  embedding: number[];
}

function sliceWithOverlap(text: string, chunkSize: number, overlap: number): string[] {
  const clean = text.trim();
  if (!clean) return [];
  if (clean.length <= chunkSize) return [clean];
  const step = Math.max(200, chunkSize - overlap);
  const out: string[] = [];
  for (let start = 0; start < clean.length; start += step) {
    const slice = clean.slice(start, start + chunkSize).trim();
    if (slice) out.push(slice);
    if (start + chunkSize >= clean.length) break;
  }
  return out;
}

/** Splits an entire document (with optional page metadata) into overlapping searchable chunks — zero truncation. */
export function splitDocumentIntoChunks(
  fullText: string,
  pages?: Array<{ page?: number; text?: string }>,
): TextChunk[] {
  const chunks: TextChunk[] = [];
  let idx = 0;

  if (pages && pages.length > 0) {
    for (const pg of pages) {
      const pageNum = typeof pg.page === 'number' ? pg.page : null;
      const pageText = (pg.text ?? '').trim();
      if (!pageText) continue;
      for (const piece of sliceWithOverlap(pageText, DOC_CHUNK_CHARS, DOC_CHUNK_OVERLAP)) {
        chunks.push({ chunkIndex: idx++, pageNumber: pageNum, content: piece });
      }
    }
    if (chunks.length > 0) return chunks;
  }

  for (const piece of sliceWithOverlap(fullText, DOC_CHUNK_CHARS, DOC_CHUNK_OVERLAP)) {
    chunks.push({ chunkIndex: idx++, pageNumber: null, content: piece });
  }
  return chunks;
}

function averageNormalized(vectors: number[][]): number[] {
  if (vectors.length === 0) return [];
  if (vectors.length === 1) return vectors[0];
  const dim = vectors[0].length;
  const sum = new Array<number>(dim).fill(0);
  for (const vec of vectors) {
    for (let i = 0; i < dim; i++) sum[i] += vec[i];
  }
  let normSq = 0;
  for (let i = 0; i < dim; i++) {
    sum[i] /= vectors.length;
    normSq += sum[i] * sum[i];
  }
  const norm = Math.sqrt(normSq);
  if (norm > 0) {
    for (let i = 0; i < dim; i++) sum[i] /= norm;
  }
  return sum;
}

/** Returns embeddings, one per input text (batched in groups of 32). */
export async function embed(texts: string[]): Promise<number[][]> {
  if (texts.length === 0) return [];

  const flatChunks: string[] = [];
  const ranges: Array<{ start: number; count: number }> = [];
  for (const text of texts) {
    const pieces = sliceWithOverlap(text, MAX_SINGLE_EMBED_CHARS, 400);
    const effective = pieces.length > 0 ? pieces : [''];
    ranges.push({ start: flatChunks.length, count: effective.length });
    flatChunks.push(...effective);
  }

  const flatVectors: number[][] = [];
  for (let start = 0; start < flatChunks.length; start += BATCH_SIZE) {
    const batch = flatChunks.slice(start, start + BATCH_SIZE);
    const vectors = await ollamaEmbed(batch);
    for (const vector of vectors) {
      if (vector.length !== DIM) {
        throw new Error(`Embedding model produced ${vector.length} dimensions; expected ${DIM}`);
      }
      flatVectors.push(vector);
    }
  }

  return ranges.map(({ start, count }) =>
    averageNormalized(flatVectors.slice(start, start + count)),
  );
}

/** Splits and embeds every chunk of a full document for page-level semantic search and RAG. */
export async function embedDocumentChunks(
  fullText: string,
  pages?: Array<{ page?: number; text?: string }>,
): Promise<{ documentEmbedding?: number[]; chunks: EmbeddedChunk[] }> {
  const textChunks = splitDocumentIntoChunks(fullText, pages);
  if (textChunks.length === 0) return { documentEmbedding: undefined, chunks: [] };

  const vectors: number[][] = [];
  for (let start = 0; start < textChunks.length; start += BATCH_SIZE) {
    const batch = textChunks.slice(start, start + BATCH_SIZE).map((c) => c.content);
    const batchVecs = await ollamaEmbed(batch);
    for (const vector of batchVecs) {
      if (vector.length !== DIM) {
        throw new Error(`Embedding model produced ${vector.length} dimensions; expected ${DIM}`);
      }
      vectors.push(vector);
    }
  }

  const embeddedChunks: EmbeddedChunk[] = textChunks.map((c, i) => ({
    ...c,
    embedding: vectors[i],
  }));

  return {
    documentEmbedding: averageNormalized(vectors),
    chunks: embeddedChunks,
  };
}

export async function embedOne(text: string): Promise<number[]> {
  return (await embed([text]))[0];
}

/** pgvector literal, e.g. "[0.1,0.2,...]" */
export function toVector(values: number[]): string {
  return `[${values.join(',')}]`;
}
