// Read-only startup timing of the board's cold path against the LIVE tracker daemon: what the host
// pays between `activated` and the first populated board frame. Does NOT call `activate()` — that
// reaps and adopts the live window's workers — so the bundle is only loaded, never activated.
// Run: cd vscode-ext/progress-harness && node_modules/.bin/jiti scripts/startup-timing.ts /Users/dmitriibaranov/Projects/private
import Module, { createRequire } from 'node:module';
import { performance } from 'node:perf_hooks';
import { resolve } from 'node:path';

const root = resolve(process.argv[2] ?? process.cwd());
const lines: string[] = [];
async function time<T>(label: string, run: () => Promise<T> | T): Promise<T> {
  const start = performance.now();
  const out = await run();
  lines.push(`${label.padEnd(44)} ${(performance.now() - start).toFixed(1).padStart(8)} ms`);
  return out;
}

// The built bundle, loaded under a stub `vscode` exactly as the smoke does — module evaluation only.
const noop = () => ({ dispose() {}, appendLine() {} });
// Own keys, not a bare Proxy: the bundle's `__toESM` copies the namespace by its own properties.
const api = () => new Proxy(noop, { get: () => noop });
const stub = Object.fromEntries(
  ['window', 'commands', 'workspace', 'Uri', 'ViewColumn', 'env', 'extensions'].map(k => [k, api()]),
);
const load = (Module as unknown as { _load: (r: string, ...a: unknown[]) => unknown })._load;
(Module as unknown as { _load: typeof load })._load = (request, ...rest) =>
  request === 'vscode' ? stub : load(request, ...rest);
await time('require dist/extension.cjs (module eval)', () =>
  createRequire(import.meta.url)(resolve(import.meta.dirname, '..', 'dist', 'extension.cjs')),
);

const { Surreal } = await import('surrealdb');
const { resolveProjectDaemon, connectDb } = await import('../src/tracker/db/daemon.ts');
const { applySchema } = await import('../src/tracker/db/schema.ts');
const { migrateLegacyStateFiles } = await import('../src/tracker/db/session-state.ts');
const { readBoard } = await import('../src/tracker/db/board-read.ts');

// Phase by phase, the same calls `connectDb` makes, on a throwaway client.
const { port, namespace } = await time('resolveProjectDaemon', () => resolveProjectDaemon(root));
const raw = new Surreal();
await time('ws connect', () => raw.connect(`ws://127.0.0.1:${port}/rpc`));
await time('signin', () => raw.signin({ username: 'root', password: 'root' }));
await time('use ns/db', () => raw.use({ namespace, database: 'guide' }));
await time('applySchema (DDL + repair probe)', () => applySchema(raw, root));
await time('migrateLegacyStateFiles', () => migrateLegacyStateFiles(raw, root));
await raw.close();

// The real path, end to end, as `TrackerRuntime.connect` → `getBoardData` run it.
const db = await time('connectDb (all of the above, as shipped)', () => connectDb(root));
const board = await time('readBoard #1 (first board read)', () => readBoard(db));
await time('readBoard #2 (warm)', () => readBoard(db));
await time('readBoard #3 (warm)', () => readBoard(db));
lines.push(`board: ${board.tasks.length} tasks, ${board.questions.length} questions`);
await db.close();

console.log(lines.join('\n'));
process.exit(0);
