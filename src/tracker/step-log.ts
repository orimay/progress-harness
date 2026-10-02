import { appendFileSync } from 'node:fs';

/**
 * Tee one `step` call to `$GUIDE_STEP_LOG`, when a harness set one.
 *
 * The progress-harness used to tee from a `guide` shim it put first on PATH. MEASURED 2026-09-17:
 * a worker ran the tracker source entry point directly for its whole
 * 60-minute run, so the shim was never in the picture, the step log was never created, and the
 * harness read that silence as a wedged worker — it judged, and nearly stopped, a run that was
 * writing progress lines the whole time. The tee belongs to the CLI: however it is invoked, the
 * run's own record is written.
 *
 * Format is the shim's, unchanged, because the harness parses it: an optional `# req <base64>`
 * line naming the request, the call's stdout, and `--end--`.
 *
 * THE REQUEST IS WRITTEN BEFORE THE PAGE RUNS. MEASURED 2026-09-26 on task:94qwi772pi7eo743nfxa:
 * the worker's `complete` moved the task to validating, the lane signalled the worker's group while
 * that call was still finishing (exit 137), and a block appended only in `finally` was never
 * written — the run read as `logged` and was sent to the judge. A header on disk first means a call
 * killed mid-flight still names its page; the harness reads an unterminated last block as a block.
 *
 * THE RESULT CARRIES ITS OWN REQUEST. MEASURED 2026-09-26 on task:ukcow18yttaetr2yh9rr: a worker's
 * final `progress` and `complete` ran concurrently, their headers landed side by side, and the two
 * outputs after them — so the harness gave `complete` the output of `progress` and read the output
 * of `complete` as a call with no page ("(unknown page)"). The output is therefore appended in ONE
 * write, headed `# res <request> <exit>`, and the harness pairs it with its `# req` by request, not
 * by position. The exit is the call's own code, or `threw` — a failed call is on the record as one.
 */
export async function withStepLog(
  payload: string | undefined,
  run: () => Promise<number>,
): Promise<number> {
  // A `GUIDE_ENGINE=mem` tracker dies with its process — a test fixture, never the run the log
  // records. MEASURED 2026-10-02: a spawn in `user-finish.test.ts` inherited a worker's log, its
  // `start tskfinish007` read as the worker's task, and the validate lane was handed that id.
  const log = process.env.GUIDE_ENGINE === 'mem' ? undefined : process.env.GUIDE_STEP_LOG;
  if (!log) return run();
  // Never let the record-keeping fail the step: a harness that set an unwritable path gets no
  // log, and the worker's own call still succeeds.
  const append = (text: string) => {
    try {
      appendFileSync(log, text);
    } catch {
      /* the tee is advisory */
    }
  };
  const request = payload ? Buffer.from(payload, 'utf8').toString('base64') : '-';
  if (payload) append(`# req ${request}\n`);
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
  let exit = 'threw';
  try {
    const code = await run();
    exit = String(code);
    return code;
  } finally {
    process.stdout.write = original;
    append(`# res ${request} ${exit}\n${captured.join('')}\n--end--\n`);
  }
}
