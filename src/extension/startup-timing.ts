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
 * 2026-10-01 a 4.5 s block in it fell while the built-in source-control extensions activated, not in our code.
 * So the last line also reports OUR blocks: each callback that runs in our async context (begun in
 * `ownTime` — activation, view resolve, webview messages — and every timer, promise and I/O
 * callback descending from it) is timed from start to return. Callbacks VS Code calls on us that
 * do not go through `ownTime` are not counted.
 *
 * THE LONGEST OWN BLOCK IS NAMED. A count says one callback held the host 0.8–1.7 s (2026-10-05/06)
 * but not which; a headless run never shows it. So a CPU profile runs in-process for the same span,
 * and the line names the async resource that ran that block and the functions sampled inside it.
 * A stack at `before` could not: a promise continuation's stack is empty there.
 */
import { AsyncLocalStorage, createHook, executionAsyncResource } from 'node:async_hooks';
import { Session } from 'node:inspector';
import { writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { monitorEventLoopDelay, performance } from 'node:perf_hooks';
import { appendLogLine } from './log-file.ts';

/** Package root, from this module's own stack frame (dir before /src/ or /dist/): own frames live under it, whatever the folder is called. */
const OWN_ROOT = /(?:file:\/\/)?(\/[^\s():]*?)\/(?:src|dist)\//.exec(new Error().stack ?? '')?.[1] ?? '';

let origin: null | number = null;
let done = false;
const loop = monitorEventLoopDelay({ resolution: 20 });

const ours = new AsyncLocalStorage<true>();
const ownBlocks: number[] = [];
let depth = 0;
/** Depth of the outermost own callback running now, -1 when none. */
let ownDepth = -1;
let ownStart = 0;
/** `ownTime`'s synchronous part is running: it is the block, so a callback run inside it is not
 *  another one — counted twice, own blocks could total more than the time that passed. */
let inOwnTime = false;
/** The longest own block so far: when it ran (performance.now() ms) and what ran it. */
let longest = { ms: -1, start: 0, end: 0, kind: '' };
const recordBlock = (start: number, kind: () => string): void => {
  const end = performance.now();
  ownBlocks.push(end - start);
  if (end - start > longest.ms) longest = { ms: end - start, start, end, kind: kind() };
};
/** `Timeout setupTimers`, `Promise`, `FSReqCallback` — the resource whose callback is running. */
const resourceKind = (): string => {
  const resource = executionAsyncResource() as { constructor?: { name?: string }; _onTimeout?: { name?: string } };
  const type = resource.constructor?.name || 'unknown';
  return resource._onTimeout?.name ? `${type} ${resource._onTimeout.name}` : type;
};
const ownHook = createHook({
  before() {
    depth++;
    if (ownDepth < 0 && !inOwnTime && ours.getStore()) {
      ownDepth = depth;
      ownStart = performance.now();
    }
  },
  after() {
    if (depth === ownDepth) {
      recordBlock(ownStart, resourceKind);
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
  inOwnTime = true;
  try {
    return ours.run(true, fn);
  } finally {
    inOwnTime = false;
    if (!done && origin !== null) recordBlock(start, () => 'ownTime');
  }
}

/**
 * `kill -USR2 <extension host pid>` writes a 30 s CPU profile of the whole host to
 * `$TMPDIR/ext-host-<pid>-<time>.cpuprofile`. For the bursts the startup profile never sees: a
 * host idling at 1% that spikes to 150% (2026-11-14). Its own Session, so a startup profile still
 * running is not disturbed.
 */
function onProfileSignal(): void {
  const session = new Session();
  session.connect();
  session.post('Profiler.enable');
  session.post('Profiler.start');
  setTimeout(() => {
    session.post('Profiler.stop', (err, result) => {
      session.disconnect();
      if (err) return;
      const path = join(tmpdir(), `ext-host-${process.pid}-${Date.now()}.cpuprofile`);
      writeFileSync(path, JSON.stringify(result.profile));
      appendLogLine(`PROFILE written ${path}`);
    });
  }, 30_000).unref();
}

/** Start the clock — the first thing `activate()` does. */
export function startupBegin(): void {
  if (process.listenerCount('SIGUSR2') === 0) process.on('SIGUSR2', onProfileSignal);
  origin = performance.now();
  done = false;
  loop.reset();
  loop.enable();
  ownBlocks.length = 0;
  longest = { ms: -1, start: 0, end: 0, kind: '' };
  depth = 0;
  ownDepth = -1;
  ownHook.enable();
  profileStart();
  setTimeout(() => {
    if (done) return;
    ownHook.disable();
    profiler?.disconnect();
    profiler = null;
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
  const line = `STARTUP +${Math.round(performance.now() - origin)} ${step} — event loop delay max ${ms(loop.max)} ms, p99 ${ms(loop.percentile(99))} ms, mean ${ms(loop.mean)} ms; ${ownSummary()}`;
  const block = longest;
  done = true;
  profileStop(profile => appendLogLine(`${line}; ${blockSummary(block, profile)}`));
}

/** `own blocks max X ms, p99 Y ms, total Z ms in N` — this extension's share of the loop. */
function ownSummary(): string {
  const sorted = [...ownBlocks].sort((a, b) => a - b);
  const at = (q: number) => Math.round(sorted[Math.min(sorted.length - 1, Math.floor(q * sorted.length))] ?? 0);
  const total = Math.round(sorted.reduce((sum, b) => sum + b, 0));
  return `own blocks max ${at(1)} ms, p99 ${at(0.99)} ms, total ${total} ms in ${sorted.length}`;
}

interface CpuProfile {
  nodes: { id: number; callFrame: { functionName: string; url: string; lineNumber: number }; children?: number[] }[];
  startTime: number;
  samples?: number[];
  timeDeltas?: number[];
}
let profiler: null | Session = null;
/** performance.now() when the profile started — its `startTime`, in our clock. */
let profileOrigin = 0;

function profileStart(): void {
  profiler?.disconnect();
  try {
    profiler = new Session();
    profiler.connect();
    profiler.post('Profiler.enable');
    profiler.post('Profiler.setSamplingInterval', { interval: 1000 });
    // Read before the call: the profile's `startTime` is when it began, and the call itself takes
    // 10–20 ms, which read after would shift every sample late into the next block's window.
    profileOrigin = performance.now();
    profiler.post('Profiler.start');
  } catch {
    profiler = null;
  }
}

function profileStop(done: (profile: CpuProfile | null) => void): void {
  const session = profiler;
  profiler = null;
  if (!session) return done(null);
  session.post('Profiler.stop', (err, result) => {
    session.disconnect();
    done(err ? null : (result.profile as CpuProfile));
  });
}

// `execFile`'s arrow is profiled as "Object.assign", the call that builds it.
const EXEC_WRAPPERS = new Set(['Object.assign', 'spawn', 'spawnSync', 'execFile', 'execFileSync', 'execSync', 'lower', 'niced', 'parts']);

/**
 * `max block 836 ms in Promise — self parseRows extension.cjs:120 610 ms, …; own frame readBoard
 * extension.cjs:900 790 ms` — what ran the longest own block: the resource whose callback it was,
 * the functions sampled on top of the stack inside it, and the innermost frame of our bundle.
 */
function blockSummary(block: typeof longest, profile: CpuProfile | null): string {
  const head = `max block ${Math.round(block.ms)} ms in ${block.kind || 'nothing'}`;
  if (!profile?.samples || !profile.timeDeltas || block.ms < 0) return `${head} — no profile`;
  const byId = new Map(profile.nodes.map(n => [n.id, n]));
  const parent = new Map<number, number>();
  for (const n of profile.nodes) for (const c of n.children ?? []) parent.set(c, n.id);
  const label = (id: number) => {
    const { functionName, url, lineNumber } = byId.get(id)!.callFrame;
    return `${functionName || '(anonymous)'}${url ? ` ${basename(url)}:${lineNumber + 1}` : ''}`;
  };
  const self = new Map<string, number>();
  const own = new Map<string, number>();
  let at = profileOrigin;
  profile.samples.forEach((id, i) => {
    const step = (profile.timeDeltas![i] ?? 0) / 1000;
    at += step;
    if (at < block.start || at > block.end) return;
    self.set(label(id), (self.get(label(id)) ?? 0) + step);
    let name = '';
    for (let n: number | undefined = id; n !== undefined; n = parent.get(n)) {
      const { url, functionName } = byId.get(n)!.callFrame;
      if (!OWN_ROOT || !url.replace(/^file:\/\//, '').startsWith(`${OWN_ROOT}/`) || url.includes('node_modules')) continue;
      name = name ? `${name} ← ${label(n)}` : label(n);
      // `low-priority.ts` wraps every exec, so "execFileSync 111 ms" alone does not say who ran it
      // (harness.log, 2026-10-13): name the caller too.
      if (!EXEC_WRAPPERS.has(functionName)) break;
    }
    if (name) own.set(name, (own.get(name) ?? 0) + step);
  });
  const top = (m: Map<string, number>, k: number) =>
    [...m].sort((a, b) => b[1] - a[1]).slice(0, k).map(([name, t]) => `${name} ${Math.round(t)} ms`).join(', ') || 'none';
  return `${head} — self ${top(self, 5)}; own frame ${top(own, 8)}`;
}
