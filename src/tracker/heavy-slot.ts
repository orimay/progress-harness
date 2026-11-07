import { linkSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { parseBranches } from './gate.ts';
import { activeRecipes } from './checkspace.ts';

/**
 * ONE HEAVY CHECK AT A TIME, MACHINE-WIDE.
 *
 * OBSERVED 2026-11-06: two folders ran several test-runner browser suites plus a type-check at once (~7
 * cores). Every folder's checks run through the one installed guide bundle, so a lock file under
 * the home dir is shared by all of them. Cap starts at 1 (spec w50d6ivb). A light check (grep,
 * ls) never queues.
 */
export const HEAVY_SLOTS = 1;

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
  for (let i = 0; i < HEAVY_SLOTS; i++) {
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

/** Block until a slot is free; returns its release. A read-only home dir means no cap, not no check. */
export function takeHeavySlot(): () => void {
  // A heavy check whose own tests run checks (this repo's suite does) would wait on itself forever.
  if (process.env.GUIDE_HEAVY_SLOT_HELD) return () => {};
  const dir = slotDir();
  try {
    mkdirSync(dir, { recursive: true });
  } catch {
    return () => {};
  }
  let lock = tryClaim(dir);
  while (lock === null) {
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
