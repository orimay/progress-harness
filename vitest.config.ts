import { defineConfig } from 'vitest/config';

/** The vendored engine + tracker suites run under vitest; the webview/extension build uses the
 *  vite configs, not this file. The extension host's dev-host smoke lives in
 *  `scripts/activation-smoke.mjs` (a real Node::Module._load patch, since a CJS bundle cannot be
 *  driven through vite-node's module runner). */
export default defineConfig({
  test: {
    // `src/extension` carries the host-side units that do NOT import `vscode` (the triage
    // supervisor and the worker registry); the modules that do import it are not testable here.
    // `src/webview` carries only PURE board vocabulary tests (no component rendering — the Vue
    // components are built by the vite webview config and proven in a real browser).
    include: [
      'src/engine/**/*.test.ts',
      'src/extension/**/*.test.ts',
      // `src/shared` is the protocol both ends import: the delta format lives there, and it is the
      // one piece whose producer and consumer MUST agree exactly, so it is proven on its own.
      'src/shared/**/*.test.ts',
      'src/tracker/**/*.test.ts',
      'src/webview/**/*.test.ts',
    ],
    environment: 'node',
    testTimeout: 30_000,
    hookTimeout: 60_000,
  },
});
