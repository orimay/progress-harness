import { existsSync, readFileSync, realpathSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { Surreal } from 'surrealdb';
import { applySchema } from './schema.ts';
import { readTagNames } from './tag-names.ts';

let dbCounter = 0;

// Pre-load the WASM binary so `connect('mem://')` does not hang on a `fetch()` Node cannot
// answer. Upstream resolved the package via bun's `import.meta.resolve`; under Node neithere
// `import.meta.resolve` (not supported by the test runner's module runner) nor `require.resolve` (the
// package ships an ESM-only exports map) are reliable, so the installed file is located by
// walking `node_modules` upward from the cwd. Best effort: could not find it → `fetch` is left
// untouched and the mem engine (test-only here) simply fails at connect.
function surrealdbWasmPath(): null | string {
  let dir = process.cwd();
  for (let i = 0; i < 10; i++) {
    const candidate = join(dir, 'node_modules', '@surrealdb', 'wasm', 'wasm', 'surrealdb_bg.wasm');
    try {
      if (existsSync(candidate)) return realpathSync(candidate);
    } catch {
      // keep walking
    }
    const parent = dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return null;
}

let wasmInitialized = false;
function ensureWasmInit(): void {
  if (wasmInitialized) return;
  wasmInitialized = true;
  const wasmPath = surrealdbWasmPath();
  if (!wasmPath) return;
  try {
    const wasmBytes = readFileSync(wasmPath);
    const originalFetch = globalThis.fetch;
    globalThis.fetch = async (input: Request | string | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      if (url.endsWith('surrealdb_bg.wasm')) {
        return new Response(wasmBytes, {
          status: 200,
          headers: { 'Content-Type': 'application/wasm' },
        });
      }
      return originalFetch(input, init);
    };
  } catch {
    // Fall through with the stock fetch — the mem engine is only reached by test code.
  }
}

/**
 * Connect to an in-memory `@surrealdb/wasm` database (ns `agent`) and apply the schema. The wasm
 * integration is loaded LAZILY and never bundled statically (`@vite-ignore`): only tests reach
 * this function, and the extension host should never pay for the wasm engine in its bundle.
 */
export async function createMemDb(dbName?: string): Promise<{ db: Surreal; dbName: string }> {
  ensureWasmInit();
  const { createWasmEngines } = await import(/* @vite-ignore */ '@surrealdb/wasm');

  const name = dbName ?? `guide-mem_${Date.now()}_${dbCounter++}`;
  const db = new Surreal({
    engines: createWasmEngines({
      capabilities: { experimental: true, functions: true },
    }),
  });
  await db.connect('mem://');
  await db.use({ namespace: 'agent', database: name });
  readTagNames(db);
  await applySchema(db);
  return { db, dbName: name };
}
