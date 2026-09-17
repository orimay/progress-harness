import tailwindcss from '@tailwindcss/vite';
import vue from '@vitejs/plugin-vue';
import { resolve } from 'node:path';
import { defineConfig } from 'vite';

/**
 * Build the VSCode WEBVIEW (Vue SPA) to dist/web/main.js + style. The host loads this script via
 * webview.asWebviewUri. CSP is enforced by the host (nonce); the bundle is self-contained.
 */
export default defineConfig({
  plugins: [vue(), tailwindcss()],
  define: {
    // Lib/ESM builds do NOT get Vite's default `process.env.NODE_ENV` injection — Vue and cva ship
    // `process.env.NODE_ENV !== "production"` guards that must be baked to "production", or the
    // bundle throws "process is not defined" the moment the webview evaluates it (blank board).
    'process.env.NODE_ENV': JSON.stringify('production'),
  },
  // The browser preview harness (preview.html + a default snapshot fixture) lives in the repo and
  // is copied into dist/web on every build. `emptyOutDir` below wipes dist/web, so anything only
  // ever hand-dropped there is destroyed by the next rebuild — these must be tracked sources.
  publicDir: resolve(__dirname, 'src/webview/preview'),
  build: {
    outDir: 'dist/web',
    emptyOutDir: true,
    copyPublicDir: true,
    lib: {
      entry: resolve(__dirname, 'src/webview/main.ts'),
      // IIFE = classic script: no module/CORS/fetch semantics inside the webview sandbox, the
      // battle-tested webview script format.
      name: 'ProgressHarness',
      formats: ['iife'],
      fileName: () => 'main.js',
    },
    rollupOptions: {
      output: {
        // Single self-contained file; the webview shell references only main.js + its css.
        inlineDynamicImports: true,
      },
    },
    sourcemap: true,
    minify: false,
    target: 'es2022',
  },
});
