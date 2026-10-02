/**
 * WHERE A WINDOW'S STARTUP GOES. `activate()` returns in well under a second, yet the first board
 * with tasks on it has landed 8–28 s later (harness.log, 2026-09-25) — and the same connect plus
 * board read takes ~1.3 s outside the host (`scripts/startup-timing.ts`). These lines split that
 * gap: each is `STARTUP +<ms since activation> <step>`, and the last one also reports how long the
 * host's event loop was held up meanwhile, which is the one thing a step's own duration cannot show.
 *
 * Written to harness.log only, and only until the first populated board frame — a diagnostic of the
 * cold path, silent for the rest of the window.
 *
 * The event-loop delay is the WHOLE host's: every extension in the window shares that loop, and on
 * 2026-10-01 a 4.5 s block in it fell while `vscode.git`/`vscode.github` activated, not in our code.
 * So the last line also reports OUR blocks: each callback that runs in our async context (begun in
 * `ownTime` — activation, view resolve, webview messages — and every timer, promise and I/O
 * callback descending from it) is timed from start to return. Callbacks VS Code calls on us that
 * do not go through `ownTime` are not counted.
 */
import { AsyncLocalStorage, createHook } from 'node:async_hooks';
import { monitorEventLoopDelay, performance } from 'node:perf_hooks';
import { appendLogLine } from './log-file.ts';

let origin: null | number = null;
let done = false;
const loop = monitorEventLoopDelay({ resolution: 20 });

const ours = new AsyncLocalStorage<true>();
const ownBlocks: number[] = [];
let depth = 0;
/** Depth of the outermost own callback running now, -1 when none. */
let ownDepth = -1;
let ownStart = 0;
const ownHook = createHook({
  before() {
    depth++;
    if (ownDepth < 0 && ours.getStore()) {
      ownDepth = depth;
      ownStart = performance.now();
    }
  },
  after() {
    if (depth === ownDepth) {
      ownBlocks.push(performance.now() - ownStart);
      ownDepth = -1;
    }
    // The hook is enabled inside VS Code's callback that calls `activate()`, so it sees that
    // callback's end without its start; going below 0 would match a stale `ownStart`.
    if (depth > 0) depth--;
  },
});
/** An empty board never posts the line that stops the meter; it stops itself by then. */
const OWN_METER_MAX_MS = 120_000;

/**
 * Run `fn` as this extension's own work: its synchronous part is timed here, and every callback
 * descending from it is timed by the hook, until the startup line is written.
 */
export function ownTime<T>(fn: () => T): T {
  if (ours.getStore() || ownDepth >= 0) return fn();
  const start = performance.now();
  try {
    return ours.run(true, fn);
  } finally {
    if (!done && origin !== null) ownBlocks.push(performance.now() - start);
  }
}

/** Start the clock — the first thing `activate()` does. */
export function startupBegin(): void {
  origin = performance.now();
  done = false;
  loop.reset();
  loop.enable();
  ownBlocks.length = 0;
  depth = 0;
  ownDepth = -1;
  ownHook.enable();
  setTimeout(() => {
    if (!done) ownHook.disable();
  }, OWN_METER_MAX_MS).unref();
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
  ownHook.disable();
  const ms = (ns: number) => Math.round(ns / 1e6);
  startupMark(
    `${step} — event loop delay max ${ms(loop.max)} ms, p99 ${ms(loop.percentile(99))} ms, mean ${ms(loop.mean)} ms; ${ownSummary()}`,
  );
  done = true;
}

/** `own blocks max X ms, p99 Y ms, total Z ms in N` — this extension's share of the loop. */
function ownSummary(): string {
  const sorted = [...ownBlocks].sort((a, b) => a - b);
  const at = (q: number) => Math.round(sorted[Math.min(sorted.length - 1, Math.floor(q * sorted.length))] ?? 0);
  const total = Math.round(sorted.reduce((sum, b) => sum + b, 0));
  return `own blocks max ${at(1)} ms, p99 ${at(0.99)} ms, total ${total} ms in ${sorted.length}`;
}
