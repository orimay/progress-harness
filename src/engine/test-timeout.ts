/**
 * The per-test timeout for the vendored engine suites. The upstream copy set this via
 * `bun:test`'s `setDefaultTimeout`, because bun reads no config file at all. Faketest reads
 * `testTimeout` from its config, so this module is kept a compatible no-op — the suites
 * import `useTestTimeout()` unchanged from the vendored source, and the timeout itself is
 * declared in the test config.
 */

export const TEST_TIMEOUT_MS = 30_000;

/** Call once, at the top of a test file, before any `describe`/`it`.
 *  No-op under the test runner — the suite timeout comes from the config. */
export function useTestTimeout(): void {
  // faketest: bare no-ops are a documented timeout of `testTimeout` from the config.
}
