import vue from '@vitejs/plugin-vue';
import { availableParallelism, loadavg } from 'node:os';
import { defineConfig } from 'vitest/config';

// Load per core, once at start, clamped 1..12: every test cap is multiplied by it (see
// src/test-scale.ts). Forks inherit the env, so the config and the tests agree.
// Measured 2026-11-08: at load 420-620 (scale clamped to 6) three cheap, synchronous tests hit the
// 180s cap at once, their timers firing ~94s late — forks frozen by the machine, not slow tests.
process.env.TEST_TIME_SCALE ??= String(
  Math.min(12, Math.max(1, Math.round((loadavg()[0] / availableParallelism()) * 10) / 10)),
);
const scale = Number(process.env.TEST_TIME_SCALE);

/** The vendored engine + tracker suites run under vitest; the webview/extension build uses the
 *  vite configs, not this file. The extension host's dev-host smoke lives in
 *  `scripts/activation-smoke.mjs` (a real Node::Module._load patch, since a CJS bundle cannot be
 *  driven through vite-node's module runner). */
export default defineConfig({
  // Compiles the `.vue` files the component tests mount. Those tests opt into a DOM per file with
  // `// @vitest-environment happy-dom`; everything else stays on `node`.
  plugins: [vue()],
  test: {
    // `src/extension` carries the host-side units that do NOT import `vscode` (the triage
    // supervisor and the worker registry); the modules that do import it are not testable here.
    // `src/webview` carries the board vocabulary tests and the component tests (`*.dom.test.ts`,
    // mounted in happy-dom with @testing-library/vue).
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
    // Moves workers.json and judges.json off the real window's copy; see the file.
    setupFiles: ['src/test-state-dir.ts'],
    // Default is one fork per core; two suites at once (worker + validator) then oversubscribe the
    // CPU until a 2s file hits the 30s timeout and new forks time out starting. Half the cores
    // keeps a single run fast and two parallel runs inside the machine.
    // Under heavy load forks can miss vitest's fixed 60s start timeout; fewer forks start faster.
    // Past scale 8 the machine is the bottleneck: one fork in ten cores competes least with it.
    maxWorkers: scale >= 8 ? '10%' : scale >= 4 ? '25%' : '50%',
    testTimeout: 30_000 * scale,
    hookTimeout: 60_000 * scale,
  },
});
