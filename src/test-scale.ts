/** Timeout scale for the test suite. Every cap a test sets (spawn timeout, per-test timeout) goes
 *  through `slow()`, so one factor stretches them all on a loaded machine. The test config
 *  measures load once at start and hands the factor to every fork in `TEST_TIME_SCALE`; set it
 *  yourself to override. Caps only bound failures, so a bigger factor never slows a passing run.
 *
 *  Measured 2026-11-07: at load 300-430 on 10 cores, 16 tests failed as CLI children hit their
 *  25s spawn cap (null exit, empty stdout) or tests hit the 30s cap; at load ~60-215 all passed. */
export const TIME_SCALE = Math.max(1, Number(process.env.TEST_TIME_SCALE) || 1);

export const slow = (ms: number): number => Math.round(ms * TIME_SCALE);
