import { readdirSync, rmSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { defineConfig, type Plugin } from 'vite';

/**
 * `emptyOutDir: false` keeps `dist/web`, but also every hashed `index-<hash>.cjs` chunk an earlier
 * build emitted. After writing, delete the top-level `.cjs`/`.map` files this build did not produce;
 * `sync-installed.mjs` mirrors `dist/`, so the installed copy is pruned with it.
 */
function pruneStaleChunks(): Plugin {
  return {
    name: 'prune-stale-chunks',
    writeBundle(options, bundle) {
      const outDir = options.dir ?? 'dist';
      readdirSync(outDir)
        .filter(file => /\.(cjs|map)$/.test(file) && !(file in bundle))
        .forEach(file => rmSync(join(outDir, file)));
    },
  };
}

/**
 * Build the VSCode EXTENSION HOST (Node side) into CJS bundles at `dist/`:
 *  - `dist/extension.cjs`   the extension main (package.json `main`)
 *  - `dist/guide-cli.cjs`   the standalone tracker CLI agent subprocesses shell out to
 *
 * Pure TS + node builtins; no Vue. `dist/` also holds the webview assets and must NOT be wiped.
 */
export default defineConfig({
  plugins: [pruneStaleChunks()],
  build: {
    outDir: 'dist',
    emptyOutDir: false,
    // Node-side bundle: SSR mode keeps node builtins native (no browser shims) and the produced
    // CJS is what the extension host and the `guide` shim exec.
    ssr: true,
    lib: {
      entry: {
        'extension': resolve(__dirname, 'src/extension/index.ts'),
        'guide-cli': resolve(__dirname, 'src/tracker/cli-main.ts'),
        'stuck-runner': resolve(__dirname, 'src/tracker/stuck-runner.ts'),
      },
      formats: ['cjs'],
      // .cjs so both are CommonJS regardless of package.json "type": "module" (VSCode's host loads
      // the extension as CJS; the guide CLI is exec'd directly by Node).
      fileName: (_format, entryName) => `${entryName}.cjs`,
    },
    rollupOptions: {
      // `vscode` is provided by the host; node builtins stay native. `@surrealdb/wasm` stays
      // EXTERNAL: the mem engine is test-only, reached through a lazy `await import()`, so its
      // 12 MB wasm must not ride inside the packaged extension. `@huggingface/transformers` is
      // external for the same reason and one more: ~345 MB of onnxruntime, including native
      // `.node` binaries rollup cannot inline at all. `embed-model.ts` reaches it through a lazy
      // `await import()` and degrades to zero vectors when it is not resolvable.
      external: ['vscode', /^node:/, '@surrealdb/wasm', '@huggingface/transformers'],
    },
    sourcemap: true,
    minify: false,
    target: 'es2022',
  },
});
