import { existsSync, readFileSync, realpathSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { Surreal } from 'surrealdb';
import { applySchema } from './schema.ts';
import { readTagNames } from './tag-names.ts';

let dbCounter = 0;

// Initialise `@surrealdb/wasm-native` from the bytes on disk before the first `connect('mem://')`.
// Left to itself it `fetch`es `index_bg.wasm` and streams it; Node cannot fetch a file URL, and
// under bun that path sometimes leaves nothing on the event loop, so the CLI exits 0 mid-connect
// with no output. Its `init` memoises, so the engine's own call later reuses this module. The file
// is found by walking `node_modules` up from the cwd and from this module (spawned CLIs run in a
// temp cwd). Not found → the engine's own loader is left to try.
function surrealdbWasmPath(): null | string {
  for (const start of [process.cwd(), dirname(fileURLToPath(import.meta.url))]) {
    const found = wasmPathFrom(start);
    if (found) return found;
  }
  return null;
}

function wasmPathFrom(start: string): null | string {
  let dir = start;
  for (let i = 0; i < 10; i++) {
    const pkg = join(dir, 'node_modules', '@surrealdb', 'wasm');
    try {
      // The binary ships in the sibling `@surrealdb/wasm-native` package (pnpm links it next door).
      if (existsSync(pkg)) {
        const candidate = join(realpathSync(pkg), '..', 'wasm-native', 'dist', 'index_bg.wasm');
        if (existsSync(candidate)) return realpathSync(candidate);
      }
    } catch {
      // keep walking
    }
    const parent = dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return null;
}

let wasmReady: Promise<void> | undefined;
function ensureWasmInit(): Promise<void> {
  wasmReady ??= (async () => {
    const wasmPath = surrealdbWasmPath();
    if (!wasmPath) return;
    const native = join(dirname(wasmPath), 'index.js');
    const { default: init } = (await import(/* @vite-ignore */ pathToFileURL(native).href)) as {
      default: (opts: { module_or_path: Uint8Array }) => Promise<unknown>;
    };
    await init({ module_or_path: readFileSync(wasmPath) });
  })();
  return wasmReady;
}

/**
 * Connect to an in-memory `@surrealdb/wasm` database (ns `agent`) and apply the schema. The wasm
 * integration is loaded LAZILY and never bundled statically (`@vite-ignore`): only tests reach
 * this function, and the extension host should never pay for the wasm engine in its bundle.
 */
export async function createMemDb(dbName?: string): Promise<{ db: Surreal; dbName: string }> {
  // `GUIDE_TEST_SURREAL_URL=ws://…` runs the same tests against a real server, one fresh database
  // per call, so queries are checked on the engine the daemon ships, not only on the wasm build.
  const url = process.env.GUIDE_TEST_SURREAL_URL;
  if (url) {
    const name = dbName ?? `guide-mem_${Date.now()}_${process.pid}_${dbCounter++}`;
    const db = new Surreal();
    await db.connect(url, { authentication: { username: 'root', password: 'root' } });
    await db.use({ namespace: 'agent', database: name });
    readTagNames(db);
    await applySchema(db);
    return { db, dbName: name };
  }
  await ensureWasmInit();
  const { createWasmEngines } = await import(/* @vite-ignore */ '@surrealdb/wasm');

  const name = dbName ?? `guide-mem_${Date.now()}_${dbCounter++}`;
  const db = new Surreal({
    engines: createWasmEngines({
      capabilities: { experimental: true, functions: true },
    }),
  });
  await db.connect('mem://');
  // 4.0 cannot run a closure inside an event or field VALUE for an unauthenticated session
  // ("IR entry point not implemented: … AUTH LIMIT"); sign in as root, as the daemon's clients do.
  await db.query("DEFINE USER root ON ROOT PASSWORD 'root' ROLES OWNER;");
  await db.signin({ username: 'root', password: 'root' });
  await db.use({ namespace: 'agent', database: name });
  readTagNames(db);
  await applySchema(db);
  return { db, dbName: name };
}
