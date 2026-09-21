/**
 * Pluggable embedder for task vectors (upstream loaded `@huggingface/transformers` + a ~22MB
 * model here — the weight behind the old 76MB bundled CLI). Embeddings only feed HNSW similarity
 * ranking; they are never correctness, so the extension defaults to an inert ZERO_EMBEDDING on
 * the schema's fixed 384 dimensions and lets a host register real vectors later via `setEmbedder`.
 */
export const EMBEDDING_DIM = 384;

export type Embedder = (texts: string[]) => Promise<number[][]>;

let _embedder: Embedder | undefined;
let warned = false;

/** Register a real embedding implementation. `setEmbedder` is an explicit opt-in: until it is
 * called, all texts embed to the shared zero vector. */
export function setEmbedder(embedder: Embedder): void {
  _embedder = embedder;
  warned = true;
}

// The embedder port is async — a real one calls out to a model. This fallback has nothing to
// await, and must still satisfy the same signature.
// oxlint-disable-next-line typescript/require-await
async function defaultEmbedder(texts: string[]): Promise<number[][]> {
  if (!warned) {
    console.warn(
      'embedding: no embedder registered — tasks are stored with zero vectors on the ' +
        `fixed ${EMBEDDING_DIM}-dimension field (schema-compatible, similarity searches inert). ` +
        'Register one with setEmbedder() to rank by relevance.',
    );
    warned = true;
  }
  return texts.map(() => new Array<number>(EMBEDDING_DIM).fill(0));
}

const embedCache = new Map<string, number[]>();

export async function embed(text: string): Promise<number[]> {
  const cached = embedCache.get(text);
  if (cached) return cached;
  const [result] = await embedBatch([text]);
  embedCache.set(text, result);
  return result;
}

/** Batch embed multiple texts in one call (more efficient than sequential embed()) */
export async function embedBatch(texts: string[]): Promise<number[][]> {
  if (texts.length === 0) return [];
  // Check cache first, only embed uncached
  const results: (null | number[])[] = texts.map(t => embedCache.get(t) ?? null);
  const uncachedIndices = results.map((r, i) => (r === null ? i : -1)).filter(i => i >= 0);
  if (uncachedIndices.length === 0) return results as number[][];

  const uncachedTexts = uncachedIndices.map(i => texts[i]);
  const embedder = _embedder ?? defaultEmbedder;
  const vectors = await embedder(uncachedTexts);
  for (let j = 0; j < uncachedTexts.length; j++) {
    results[uncachedIndices[j]] = vectors[j];
    embedCache.set(uncachedTexts[j], vectors[j]);
  }
  return results as number[][];
}

export function cosineSimilarity(a: number[], b: number[]): number {
  let dot = 0;
  let normA = 0;
  let normB = 0;
  for (let i = 0; i < a.length; i++) {
    dot += a[i] * b[i];
    normA += a[i] * a[i];
    normB += b[i] * b[i];
  }
  return dot / (Math.sqrt(normA) * Math.sqrt(normB));
}

/** `acs`/`dx_notes` are OPTIONAL and additive: a task with neither yet produces the exact same text
 * it always did, so this widening never perturbs an existing embedding calibration. Once a task
 * HAS ACs or dx_notes its embedding text grows to match, and that holds no matter when they
 * arrived — `insertTask` passes whichever of the five it was given at creation, and
 * `updateTaskFields`/`appendAcToTask` re-embed from the full resulting text on every enrichment
 * (see `db/tasks.ts`). One canonical text, one meaning per task. */
export function embeddingText(t: {
  title: string;
  summary: string;
  tags: string[];
  acs?: string[];
  dx_notes?: string;
}): string {
  let text = `${t.title} | ${t.summary} | ${t.tags.join(',')}`;
  if (t.acs && t.acs.length > 0) text += ` | ${t.acs.join(' | ')}`;
  if (t.dx_notes) text += ` | ${t.dx_notes}`;
  return text;
}
