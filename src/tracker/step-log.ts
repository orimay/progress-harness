import { appendFileSync } from 'node:fs';

/**
 * Tee one `step` call to `$GUIDE_STEP_LOG`, when a harness set one.
 *
 * The progress-harness used to tee from a `guide` shim it put first on PATH. MEASURED 2026-09-17:
 * a worker ran the CLI directly (`vpx bun packages/guide-cli/src/index.ts step …`) for its whole
 * 60-minute run, so the shim was never in the picture, the step log was never created, and the
 * harness read that silence as a wedged worker — it judged, and nearly stopped, a run that was
 * writing progress lines the whole time. The tee belongs to the CLI: however it is invoked, the
 * run's own record is written.
 *
 * Format is the shim's, unchanged, because the harness parses it: an optional `# req <base64>`
 * line naming the request, the call's stdout, and `--end--`.
 */
export async function withStepLog<T>(
  payload: string | undefined,
  run: () => Promise<T>,
): Promise<T> {
  const log = process.env.GUIDE_STEP_LOG;
  if (!log) return run();
  const captured: string[] = [];
  // The ORIGINAL reference, put back untouched in `finally` — binding a copy here would restore a
  // different function than the one taken away, and a nested tee would never unwind.
  // oxlint-disable-next-line typescript/unbound-method
  const original = process.stdout.write;
  const write = original.bind(process.stdout);
  process.stdout.write = ((chunk: Parameters<typeof write>[0], ...rest: unknown[]) => {
    captured.push(typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8'));
    return (write as (...args: unknown[]) => boolean)(chunk, ...rest);
  }) as typeof process.stdout.write;
  try {
    return await run();
  } finally {
    process.stdout.write = original;
    const head = payload ? `# req ${Buffer.from(payload, 'utf8').toString('base64')}\n` : '';
    // Never let the record-keeping fail the step: a harness that set an unwritable path gets no
    // log, and the worker's own call still succeeds.
    try {
      appendFileSync(log, `${head}${captured.join('')}\n--end--\n`);
    } catch {
      /* the tee is advisory */
    }
  }
}
