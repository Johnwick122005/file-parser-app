/** Minimal client for the local Ollama HTTP API (chat + embeddings). */
const BASE = (process.env.OLLAMA_BASE_URL ?? 'http://localhost:11434').replace(/\/+$/, '');
export const CHAT_MODEL = process.env.OLLAMA_CHAT_MODEL ?? 'llama3.2:1b';
export const EMBED_MODEL = process.env.OLLAMA_EMBED_MODEL ?? 'nomic-embed-text';

const rawTimeout = Number(process.env.OLLAMA_TIMEOUT_MS ?? 180_000);
const TIMEOUT_MS = Number.isFinite(rawTimeout) && rawTimeout > 0 ? rawTimeout : 180_000;

export interface ChatMessage {
  role: 'system' | 'user' | 'assistant';
  content: string;
}

interface EmbedResponse {
  embeddings?: unknown;
}

interface ChatResponse {
  message?: { content?: unknown };
}

async function post(path: string, body: unknown): Promise<unknown> {
  let response: Response;
  try {
    response = await fetch(`${BASE}${path}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
  } catch (err) {
    throw new Error(`Ollama unreachable at ${BASE}`, { cause: err });
  }
  if (!response.ok) {
    throw new Error(`Ollama ${path} failed (${response.status}): ${(await response.text()).slice(0, 300)}`);
  }
  return (await response.json()) as unknown;
}

/** Embeddings from Ollama's /api/embed, one vector per input string. */
export async function ollamaEmbed(texts: string[]): Promise<number[][]> {
  if (texts.length === 0) return [];
  const data = (await post('/api/embed', { model: EMBED_MODEL, input: texts })) as EmbedResponse;
  const vectors = data?.embeddings;
  if (!Array.isArray(vectors) || vectors.length !== texts.length) {
    throw new Error(
      `Ollama returned ${Array.isArray(vectors) ? vectors.length : 0} embeddings for ${texts.length} inputs`,
    );
  }
  return vectors.map((vector: unknown) => {
    if (!Array.isArray(vector)) throw new Error('Ollama returned a malformed embedding');
    return vector.map((val) => {
      const n = Number(val);
      if (!Number.isFinite(n)) throw new Error('Ollama returned non-finite embedding value');
      return n;
    });
  });
}

/** Single-shot chat completion (no streaming) from Ollama's /api/chat. */
export async function ollamaChat(messages: ChatMessage[]): Promise<string> {
  const data = (await post('/api/chat', {
    model: CHAT_MODEL,
    messages,
    stream: false,
    options: { temperature: 0.2 },
  })) as ChatResponse;
  const content = data?.message?.content;
  if (typeof content !== 'string') throw new Error('Ollama chat response had no content');
  return content.trim();
}

/** Best-effort status used by /api/health; never throws. */
export async function ollamaStatus(): Promise<{
  baseUrl: string;
  chatModel: string;
  embedModel: string;
  models: string[];
  reachable: boolean;
  error?: string;
}> {
  const info: {
    baseUrl: string;
    chatModel: string;
    embedModel: string;
    models: string[];
    reachable: boolean;
    error?: string;
  } = {
    baseUrl: BASE,
    chatModel: CHAT_MODEL,
    embedModel: EMBED_MODEL,
    models: [],
    reachable: false,
  };
  try {
    const response = await fetch(`${BASE}/api/tags`, { signal: AbortSignal.timeout(5000) });
    if (!response.ok) return info;
    const data = (await response.json()) as { models?: { name: string }[] };
    info.models = (data.models ?? []).map((m) => m.name);
    info.reachable = true;
  } catch (err) {
    // The API still works for non-AI endpoints when Ollama is down.
    info.error = String(err);
  }
  return info;
}
