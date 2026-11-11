import { appendFileSync, linkSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { availableParallelism, homedir, loadavg } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from '../shared/low-priority.ts';
import { parseBranches } from './gate.ts';
import { activeRecipes } from './checkspace.ts';

/**
 * ONE HEAVY CHECK AT A TIME, MACHINE-WIDE.
 *
 * OBSERVED 2026-11-06: two folders ran several test-runner browser suites plus a type-check at once (~7
 * cores). Every folder's checks run through the one installed guide bundle, so a lock file under
 * the home dir is shared by all of them. Cap starts at 1 (spec w50d6ivb). A light check (grep,
 * ls) never queues.
 *
 * `GUIDE_HEAVY_SLOTS` sets the cap (0 = uncapped), so `runs.jsonl` can gather history under each
 * setting during normal work (task lcnereom).
 */
const DEFAULT_HEAVY_SLOTS = 1;
export function heavySlots(): number {
  const env = process.env.GUIDE_HEAVY_SLOTS;
  const n = env === undefined || env === '' ? Number.NaN : Number(env);
  return Number.isInteger(n) && n >= 0 ? n : DEFAULT_HEAVY_SLOTS;
}

export function isHeavyCheck(cmd: string): boolean {
  const { testRunners, heavyTools, packageManagers, heavySubcommands } = activeRecipes();
  return parseBranches(cmd).some(branch => {
    const words = branch.map(t => t.split('/').pop() ?? t);
    return words.some(
      (w, i) =>
        testRunners.includes(w) ||
        heavyTools.includes(w) ||
        (packageManagers.includes(w) && heavySubcommands.includes(words[i + 1] ?? '')),
    );
  });
}

function slotDir(): string {
  return process.env.GUIDE_HEAVY_SLOT_DIR ?? join(homedir(), '.cache', 'progress-harness', 'heavy-checks');
}

function ownerAlive(lock: string): boolean {
  let pid: number;
  try {
    pid = Number(readFileSync(lock, 'utf8').trim());
  } catch {
    return false;
  }
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'EPERM';
  }
}

function tryClaim(dir: string): string | null {
  for (let i = 0; i < heavySlots(); i++) {
    const lock = join(dir, `slot-${i}.lock`);
    if (!ownerAlive(lock)) rmSync(lock, { force: true });
    // Pid written first, then linked in: `link` fails if the lock exists, and a reader never sees
    // an empty lock (which it would take for a dead owner and delete).
    const tmp = `${lock}.${process.pid}`;
    writeFileSync(tmp, String(process.pid));
    try {
      linkSync(tmp, lock);
      return lock;
    } catch {
      continue;
    } finally {
      rmSync(tmp, { force: true });
    }
  }
  return null;
}

const sleeper = new Int32Array(new SharedArrayBuffer(4));

/** Who holds the slot now, for a caller that gave up waiting: pid and command line. */
export function heavySlotHolder(): string {
  const lock = join(slotDir(), 'slot-0.lock');
  let pid = '';
  try {
    pid = readFileSync(lock, 'utf8').trim();
  } catch {
    return 'nobody (freed just now)';
  }
  const ps = spawnSync('ps', ['-o', 'command=', '-p', pid], { encoding: 'utf8' });
  const command = (ps.stdout ?? '').trim().slice(0, 160);
  return command ? `pid ${pid} (\`${command}\`)` : `pid ${pid}`;
}

/**
 * Block until a slot is free; returns its release, or null once `maxWaitMs` passed without one.
 * A read-only home dir means no cap, not no check.
 *
 * The bound exists for the interactive `complete` (task e2kun8ctzx7hx4rrkw9e, 2026-11-08): it
 * waited here without limit and without a word while another lane's heavy check held the slot,
 * and the worker's shell killed it at 230s five times. Detached runs keep the unbounded wait.
 */
export function takeHeavySlot(maxWaitMs = Number.POSITIVE_INFINITY): (() => void) | null {
  // A heavy check whose own tests run checks (this repo's suite does) would wait on itself forever.
  if (process.env.GUIDE_HEAVY_SLOT_HELD || heavySlots() === 0) return () => {};
  const dir = slotDir();
  try {
    mkdirSync(dir, { recursive: true });
  } catch {
    return () => {};
  }
  const deadline = Date.now() + maxWaitMs;
  let lock = tryClaim(dir);
  while (lock === null) {
    if (Date.now() >= deadline) return null;
    Atomics.wait(sleeper, 0, 0, 200);
    lock = tryClaim(dir);
  }
  const held = lock;
  process.env.GUIDE_HEAVY_SLOT_HELD = '1';
  return () => {
    delete process.env.GUIDE_HEAVY_SLOT_HELD;
    rmSync(held, { force: true });
  };
}

/**
 * HISTORY FOR JUDGING THE CAP (task lcnereom, user 2026-11-11: measure from real runs, never a
 * staged load). One JSON line per heavy run: slot wait, run time, outcome, cap in force, and the
 * 1-minute load average against core count as the run ends, since the cap exists to leave the
 * machine usable for the user. A lost line costs one sample, never a check.
 */
export function logHeavyRun(run: { cmd: string; waitMs: number; ms: number; exitCode: number; timedOut: boolean }): void {
  try {
    mkdirSync(slotDir(), { recursive: true });
    appendFileSync(
      join(slotDir(), 'runs.jsonl'),
      `${JSON.stringify({ at: new Date().toISOString(), slots: heavySlots(), load: loadavg()[0], cores: availableParallelism(), ...run, cmd: run.cmd.slice(0, 200) })}\n`,
    );
  } catch {
    // See above.
  }
}
