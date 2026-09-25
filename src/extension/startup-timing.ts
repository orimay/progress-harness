/**
 * WHERE A WINDOW'S STARTUP GOES. `activate()` returns in well under a second, yet the first board
 * with tasks on it has landed 8–28 s later (harness.log, 2026-09-25) — and the same connect plus
 * board read takes ~1.3 s outside the host (`scripts/startup-timing.ts`). These lines split that
 * gap: each is `STARTUP +<ms since activation> <step>`, and the last one also reports how long the
 * host's event loop was held up meanwhile, which is the one thing a step's own duration cannot show.
 *
 * Written to harness.log only, and only until the first populated board frame — a diagnostic of the
 * cold path, silent for the rest of the window.
 */
import { monitorEventLoopDelay, performance } from 'node:perf_hooks';
import { appendLogLine } from './log-file.ts';

let origin: null | number = null;
let done = false;
const loop = monitorEventLoopDelay({ resolution: 20 });

/** Start the clock — the first thing `activate()` does. */
export function startupBegin(): void {
  origin = performance.now();
  done = false;
  loop.reset();
  loop.enable();
  appendLogLine('STARTUP +0 activating');
}

/** One step of the cold path; `sinceMs` is when the step itself started, for its own duration. */
export function startupMark(step: string, sinceMs?: number): void {
  if (origin === null || done) return;
  const now = performance.now();
  const took = sinceMs === undefined ? '' : ` (${Math.round(now - sinceMs)} ms)`;
  appendLogLine(`STARTUP +${Math.round(now - origin)} ${step}${took}`);
}

/** The first frame with tasks on it: the last line, with the event-loop delay seen until now. */
export function startupEnd(step: string): void {
  if (origin === null || done) return;
  loop.disable();
  const ms = (ns: number) => Math.round(ns / 1e6);
  startupMark(
    `${step} — event loop delay max ${ms(loop.max)} ms, p99 ${ms(loop.percentile(99))} ms, mean ${ms(loop.mean)} ms`,
  );
  done = true;
}
