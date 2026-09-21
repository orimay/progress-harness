#!/usr/bin/env node
/**
 * Re-embed every task row that carries an all-zero vector.
 *
 * A zero vector is what `embed.ts` writes when no embedder is registered (and what
 * `embedOrFallback` writes when a real one fails): schema-valid on the HNSW field's fixed 384
 * dimensions, and invisible to search forever after, because `vector::similarity::cosine` against
 * an all-zero vector is 0/0 — `NaN`. Such a row can still be pulled into a `<|K,COSINE|>` top-k
 * and then sorts as an unranked `NaN` beside real scores.
 *
 * This is the repair. It is IDEMPOTENT — a run with nothing to fix reports zero rows and writes
 * nothing — so it is safe after any window in which the model could not be loaded.
 *
 *     node scripts/reembed-zero-vectors.mjs [--root /path/to/project] [--dry-run]
 *
 * It talks to the project's running tracker daemon over HTTP (port and namespace read from
 * `.guide/`), rather than opening the store itself: the daemon is already holding it.
 *
 * The embedding text comes from the tracker's own `embeddingText()` and the vectors from the same
 * `embed-model.ts` the CLI registers, so a repaired row is byte-for-byte what `insertTask` would
 * have written. Both are imported straight from `src/` under Node's TypeScript stripping — do not
 * re-derive either formula here, or repaired rows would drift from live ones.
 */
import { readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { registerModelEmbedder } from '../src/tracker/embed-model.ts';
import { embed, embeddingText } from '../src/tracker/embed.ts';

const HOST = '127.0.0.1';

const args = process.argv.slice(2);
const dryRun = args.includes('--dry-run');
const rootFlag = args.indexOf('--root');
const root = resolve(
  rootFlag >= 0
    ? args[rootFlag + 1]
    : (process.env.GUIDE_PROJECT_ROOT ??
        join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..')),
);

const guideDir = join(root, '.guide');
const port = readFileSync(join(guideDir, 'port'), 'utf8').trim();
const namespace = readFileSync(join(guideDir, 'namespace'), 'utf8').trim();

/** Run one SQL statement against the project daemon and return its first result set. */
async function sql(statement) {
  const response = await fetch(`http://${HOST}:${port}/sql`, {
    method: 'POST',
    headers: {
      'Accept': 'application/json',
      'Authorization': `Basic ${Buffer.from('root:root').toString('base64')}`,
      'surreal-ns': namespace,
      'surreal-db': 'guide',
    },
    body: statement,
  });
  if (!response.ok) throw new Error(`daemon HTTP ${response.status}: ${await response.text()}`);
  const [first] = await response.json();
  if (first.status !== 'OK') throw new Error(`query failed: ${JSON.stringify(first)}`);
  return first.result;
}

console.error(`reembed: ${root} (daemon :${port}, ns ${namespace})`);

const rows = await sql(
  'SELECT id, title, summary, tags, acs, dx_notes FROM task WHERE vector::magnitude(embedding) == 0;',
);
console.error(`reembed: ${rows.length} task row(s) carry an all-zero vector.`);
if (rows.length === 0 || dryRun) process.exit(0);

registerModelEmbedder();
// From here the ONNX runtime is loaded, and `process.exit()` while it is up ABORTS (status 134,
// `libc++abi: ... mutex lock failed`) — see `cli-main.ts`'s `endRun`. Set the code and fall off
// the end instead.

let repaired = 0;
for (const row of rows) {
  const text = embeddingText({
    title: row.title ?? '',
    summary: row.summary ?? '',
    tags: row.tags ?? [],
    acs: row.acs ?? undefined,
    dx_notes: row.dx_notes ?? undefined,
  });
  const vector = await embed(text);
  // `type::record` (SurrealDB 3's name for the old `type::thing`) so an id with punctuation in
  // it can never be read as SQL.
  const id = String(row.id).slice('task:'.length);
  await sql(
    `UPDATE type::record('task', '${id}') SET embedding = ${JSON.stringify(vector)} RETURN NONE;`,
  );
  repaired += 1;
  if (repaired % 25 === 0) console.error(`reembed: ${repaired}/${rows.length}`);
}

const [{ count = 0 } = {}] = await sql(
  'SELECT count() FROM task WHERE vector::magnitude(embedding) == 0 GROUP ALL;',
);
console.error(`reembed: repaired ${repaired} row(s); ${count} zero vector(s) remain.`);
process.exitCode = count === 0 ? 0 : 1;
