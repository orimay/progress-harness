/**
 * The REAL liveness probe: is a background agent running right now?
 *
 * The status readout used to answer that from the tracker's counts alone — `active > 0` meant
 * "AGENT RUNNING". That measures the TASK, not the agent: a task stays `in_progress` after the
 * worker holding it was killed, so the one state the user most needs to see (work assigned to
 * nobody) was displayed as healthy. This reads the liveness sentinels `hooks/lifecycle.sh` drops
 * at spawn (`.guide/agent-live-<session>-<agent>`) and verifies the recorded process is still
 * there, so "running" is an observation instead of an inference.
 *
 * Deliberately tolerant in one direction only: anything it cannot verify counts as ALIVE
 * (sentinel from a plugin version that recorded no pid, half-written file mid-spawn). A false
 * "running" is a stale display; a false "not running" would tell the user to relaunch work that
 * is in flight.
 */

import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

const PREFIX = 'agent-live-';
const WAIT_PREFIX = 'agent-wait-';

export interface LiveAgent {
  /** Subagent type verbatim as the user saw it spawn, e.g. `progress-guide:guide-worker`. */
  type: string;
  /** The Task call's description, or '' when the sentinel carries none. */
  description: string;
  /** Epoch SECONDS the agent was spawned; null when the sentinel is unreadable. */
  startedAt: number | null;
  /** Process that spawned it; null when the sentinel recorded none (then it cannot be verified). */
  pid: number | null;
}

/** Does this process exist? Any error other than "not permitted" means it does not. */
export function pidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    // EPERM: it exists, it just is not ours to signal.
    return (err as { code?: string } | null)?.code === 'EPERM';
  }
}

/** Every agent still running under `projectDir`, newest first. Never throws. */
export function readLiveAgents(
  projectDir: string,
  isAlive: (pid: number) => boolean = pidAlive,
): LiveAgent[] {
  const dir = join(projectDir, '.guide');
  let names: string[];
  try {
    names = readdirSync(dir).filter(name => name.startsWith(PREFIX));
  } catch {
    return [];
  }
  const agents: LiveAgent[] = [];
  for (const name of names) {
    let lines: string[];
    try {
      lines = readFileSync(join(dir, name), 'utf8').split('\n');
    } catch {
      continue;
    }
    const startedAt = Number.parseInt(lines[0] ?? '', 10);
    const pid = Number.parseInt(lines[3] ?? '', 10);
    const agent: LiveAgent = {
      type: (lines[1] ?? '').trim() || 'agent',
      description: (lines[2] ?? '').trim(),
      startedAt: Number.isFinite(startedAt) ? startedAt : null,
      pid: Number.isFinite(pid) ? pid : null,
    };
    if (agent.pid !== null && !isAlive(agent.pid)) continue; // stale sentinel: the owner is gone
    agents.push(agent);
  }
  return agents.sort((a, b) => (b.startedAt ?? 0) - (a.startedAt ?? 0));
}

/**
 * THE WAIT RECORD — the parent's own statement of WHICH agent it is waiting on, and for WHICH task.
 *
 * The gate could never tell "a live worker is holding this task" from "this task is in progress and
 * nothing is running": `active > 0` is the tracker's checkout, not a liveness reading. So the wait
 * block hedged on every fire with the RESUME PATH ("if NO task worker is actually running, spawn
 * one") — the bulk of a block that a background worker makes the parent re-read at every turn end.
 *
 * Why this is a SECOND store and not the `agent-live-` sentinels above:
 *   - `hooks/lifecycle.sh` used to delete EVERY remaining sentinel in its `Stop:*` branch (reporting
 *     them as deaths), and the Stop gate reads on that same event. A backgrounded worker outlives its
 *     parent's turn by definition, so its sentinel was gone from the first stop onwards and reading
 *     it here would have turned a live worker into a false RESUME PATH. That branch now PROVES the
 *     death first (it probes the owner pid on record 4 and keeps any sentinel whose owner still
 *     exists), so the sentinels ARE readable across stops — which is what lets the Stop gate
 *     cross-check a wait record against process existence (`waitVouchingFor` in engine.ts). They
 *     still do not replace this store: what the gate must know is WHICH TASK is being held (below),
 *     and a sentinel is keyed by agent type and names no task.
 *   - the sentinels are keyed by agent TYPE, so two workers of one type share a record. These are
 *     keyed by the TASK — the fact the gate actually has to check — so a record left over from a
 *     finished worker cannot vouch for whatever task is in progress now. (Per-SPAWN identity for two
 *     same-type agents is NOT what this fixes; the tracker permits one in-progress task at a time,
 *     so there is never a second task worker legitimately to wait on.)
 *
 * A record is an assertion with an expiry, renewed by the parent each time it holds, and removed the
 * moment its Task call returns (`PostToolUse:Task` in lifecycle.sh — the one real end-of-agent
 * signal). Everything unreadable is reported as such and read as EXPIRED by the gate: the tolerance
 * here runs opposite to `readLiveAgents`, because a wrong "still running" would silence the gate
 * over an abandoned task, while a wrong "not running" only costs one loud block.
 */
export interface AgentWait {
  /** Subagent type the parent says it spawned, e.g. `progress-guide:guide-worker`. */
  agent: string;
  /** The task that agent was briefed with — the gate quiets for that task and no other. */
  task: string;
  /** Epoch SECONDS the assertion lapses at; null when unreadable (treated as long expired). */
  expiresAt: number | null;
}

/** Every wait the parent has recorded under `projectDir`. Never throws. */
export function readAgentWaits(projectDir: string): AgentWait[] {
  const dir = join(projectDir, '.guide');
  let names: string[];
  try {
    names = readdirSync(dir).filter(name => name.startsWith(WAIT_PREFIX));
  } catch {
    return [];
  }
  const waits: AgentWait[] = [];
  for (const name of names) {
    let lines: string[];
    try {
      lines = readFileSync(join(dir, name), 'utf8').split('\n');
    } catch {
      continue;
    }
    const expiresAt = Number.parseInt(lines[0] ?? '', 10);
    waits.push({
      agent: (lines[1] ?? '').trim(),
      task: (lines[2] ?? '').trim(),
      expiresAt: Number.isFinite(expiresAt) ? expiresAt : null,
    });
  }
  return waits;
}
