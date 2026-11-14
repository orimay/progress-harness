import { availableParallelism, loadavg } from 'node:os';
import { inRoot, type WorkerClaim } from './worker-registry.ts';

/**
 * THE MACHINE IS BUSY, SO ITS TIMINGS MEAN NOTHING.
 *
 * OBSERVED 2026-10-28 (task b8obtg89j17ph375b3ad): workers from several projects on one 10-core
 * machine drove the load average to 79, 130 and 226; the same spec took 31-192s, and a worker
 * reverted a possible win as "gain not measurable". Two answers, both keyed on the 1-min load:
 *  - the task lane does not start a second task worker (the CPU-heavy one) while it is busy;
 *  - a running worker is told, after every tool result, that wall-clock timings are invalid and
 *    to keep working with what exists. USER, 2026-10-29: deferring to a quieter moment is not
 *    always an option.
 */

/**
 * Busy above this many runnable processes per core: 30 on a 10-core machine. USER, 2026-11-14:
 * 1.5 (15) held every project at one task lane, because the idle background (VS Code, Chrome,
 * one worker's own checks) already sits at 17-24.
 */
export const LOAD_BUSY_PER_CORE = 3;

export interface LoadReading {
  load: number;
  cores: number;
}

export function readLoad(): LoadReading {
  return { load: loadavg()[0] ?? 0, cores: availableParallelism() };
}

export function machineBusy({ load, cores }: LoadReading): boolean {
  return load > cores * LOAD_BUSY_PER_CORE;
}

/**
 * Why the task lane of `root` holds its next spawn, or null: busy AND a task worker of THIS folder
 * already running. Workers in other folders do not count: OBSERVED 2026-11-02, one in another
 * project held a folder with none of its own for as long as the load stayed high.
 */
export function loadHold(
  reading: LoadReading,
  live: WorkerClaim[],
  root: string,
): null | { load: number; threshold: number; running: number } {
  if (!machineBusy(reading)) return null;
  const running = live.filter(c => c.role === 'task' && inRoot(c, root)).length;
  if (running === 0) return null;
  return { load: reading.load, threshold: reading.cores * LOAD_BUSY_PER_CORE, running };
}

/** What a running worker is told while the machine is busy; undefined when it is not. */
export function loadNote(reading: LoadReading): string | undefined {
  if (!machineBusy(reading)) return undefined;
  return [
    `⚠ MACHINE BUSY (from harness that runs you) — load ${reading.load.toFixed(0)} on ${reading.cores} cores. Wall-clock timings are INVALID now.`,
    'Keep working with what exists: compare CPU time (`/usr/bin/time`, user+sys) or counts, repeat runs and take the minimum, report the noise.',
    'Do NOT defer, and do NOT revert or drop a change only because its wall-time gain is not measurable now — log it as unmeasured.',
  ].join('\n');
}
