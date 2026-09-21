/**
 * The REAL embedder behind `embed.ts`'s `setEmbedder` port: `Xenova/all-MiniLM-L6-v2` through
 * `@huggingface/transformers`, mean-pooled and L2-normalized to the schema's 384 dimensions.
 *
 * Why this model and not a lighter one: it is the model every stored task vector was written
 * with, and `step.ts`'s duplicate/merge thresholds are MEASURED against it (see
 * `CAPTURE_DUPLICATE_THRESHOLD` and the overlap gate). A different model would keep the numbers
 * and silently change what they mean.
 *
 * Why the import is dynamic and the dependency external: it drags ~345 MB of onnxruntime behind
 * it (`vite.ext.config.ts` keeps it out of the bundle, the same treatment `@surrealdb/wasm`
 * gets). Nothing loads until something actually embeds, so a `guide` call that never touches a
 * vector — which is nearly all of them — pays nothing. When the package cannot be resolved at all
 * (a VSIX install, which does not ship it) the zero-vector fallback of `embed.ts` is reproduced
 * here, loudly, so search degrades to "unranked" instead of failing.
 *
 * Register it from a process entry point (`cli-main.ts`, the extension host's `activate`), never
 * from tracker code: the test suite drives the tracker directly and must keep the inert default.
 */
import { homedir } from 'node:os';
import { join } from 'node:path';
import { EMBEDDING_DIM, type Embedder, setEmbedder } from './embed.ts';

const MODEL = 'Xenova/all-MiniLM-L6-v2';

/** Persistent model cache — survives node_modules reinstalls, and is already populated on a
 * machine that ever ran the pre-harness CLI (~22 MB for this model). */
const CACHE_DIR = join(homedir(), '.claude', 'memory', 'models');

/** One forward pass per 32 texts. Above this the batch stops paying for itself in memory. */
const BATCH_SIZE = 32;

type FeatureExtractor = (
  texts: string[],
  options: { pooling: 'mean'; normalize: boolean },
) => Promise<{ data: Float32Array }>;

/** The in-flight or settled load. `undefined` inside the promise means "tried, cannot" — the
 * attempt is made once per process and never retried. */
let loading: Promise<FeatureExtractor | undefined> | undefined;

let runtimeBooted = false;

/**
 * Has the ONNX runtime been booted in THIS process?
 *
 * Only `process.exit()` cares. An explicit exit while the runtime is loaded ABORTS the process —
 * `libc++abi: terminating due to uncaught exception ... mutex lock failed`, status 134 — AFTER
 * the page has already been printed in full (measured 2026-09-21 on a live `search` under the
 * harness's own node). Letting the process fall off the end tears the same runtime down cleanly,
 * so `cli-main.ts` asks this before deciding which of the two it can afford.
 */
export function embedderLoaded(): boolean {
  return runtimeBooted;
}

async function loadPipeline(): Promise<FeatureExtractor | undefined> {
  try {
    const { env, pipeline } = await import('@huggingface/transformers');
    env.cacheDir = CACHE_DIR;
    // stderr, never stdout: stdout is the page body an agent parses, and this notice would
    // otherwise land above the page's own STEP line.
    console.error(`Loading embedding model ${MODEL} (first time may download ~22MB)...`);
    const extract = (await pipeline('feature-extraction', MODEL, {
      dtype: 'fp32',
    })) as unknown as FeatureExtractor;
    runtimeBooted = true;
    return extract;
  } catch (caught) {
    const message = caught instanceof Error ? caught.message : String(caught);
    console.error(
      `embedding: ${MODEL} could not be loaded (${message}) — falling back to zero vectors on ` +
        `the fixed ${EMBEDDING_DIM}-dimension field. Writes stay schema-valid; similarity ` +
        'searches return NaN and rank nothing until the model is available again.',
    );
    return undefined;
  }
}

const zeros = (count: number): number[][] =>
  Array.from({ length: count }, () => new Array<number>(EMBEDDING_DIM).fill(0));

const modelEmbedder: Embedder = async texts => {
  loading ??= loadPipeline();
  const extract = await loading;
  if (!extract) return zeros(texts.length);

  const vectors: number[][] = [];
  for (let start = 0; start < texts.length; start += BATCH_SIZE) {
    const batch = texts.slice(start, start + BATCH_SIZE);
    const { data } = await extract(batch, { pooling: 'mean', normalize: true });
    for (let j = 0; j < batch.length; j++) {
      vectors.push(Array.from(data.slice(j * EMBEDDING_DIM, (j + 1) * EMBEDDING_DIM)));
    }
  }
  return vectors;
};

/** Point the tracker's embedder port at the real model. Idempotent; call once at process start. */
export function registerModelEmbedder(): void {
  setEmbedder(modelEmbedder);
}
