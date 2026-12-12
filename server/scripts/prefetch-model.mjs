/** Warms the embedding-model cache at image build time (best effort). */
import { pipeline, env } from '@huggingface/transformers';

if (process.env.HF_HOME) env.cacheDir = process.env.HF_HOME;
const model = process.env.EMBEDDING_MODEL ?? 'Xenova/all-MiniLM-L6-v2';
await pipeline('feature-extraction', model);
console.log(`Cached embedding model: ${model}`);
