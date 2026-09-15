import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

/**
 * The OBSERVED lane a live agent holds — read straight off the liveness sentinels
 * `plugins/progress-guide/hooks/lifecycle.sh` drops at spawn (`.guide/agent-live-<session>-
 * <agent>`, one record per line: epoch / agent type / description / owner pid). This is a
 * miniature of `plugins/progress-guide/shared/liveness.ts`'s `readLiveAgents`, duplicated here
 * (not imported) because `packages/guide-cli` and `plugins/progress-guide` are separate
 * repos/packages and this side only needs one bit: which LANE (task vs triage), not the full
 * `LiveAgent` shape.
 *
 * Exists to close the same hole `orchestrationState`'s `liveLane` field closes: `active`/
 * `triaging` are message/task CHECKOUTS in the tracker, so a live triage agent doing lane work
 * that never checks out a message (verifying a fulfillment page) is invisible to them for its
 * whole run. This reads an ACTUAL running process instead of inferring one from queue contents.
 *
 * `task` wins when both are observed live at once — WORKING is the stronger claim, and under the
 * adopted serialization mitigation (never a triage worker while a task worker is live, and vice
 * versa) the two should not co-occur in the first place; this is the tie-break for the case where
 * they briefly do (a spawn racing a stop, or the mitigation not yet universally wired).
 *
 * Tolerant in the same direction `readLiveAgents` is: an unverifiable sentinel (no pid, or a pid
 * this process cannot signal because it belongs to another user) counts as ALIVE. A false
 * "nothing is running" is the wrong answer for a status line the user reads to decide whether to
 * relaunch work that is actually in flight.
 */
export const LiveLane = {
  task: 'task',
  triage: 'triage',
} as const;
export type LiveLane = (typeof LiveLane)[keyof typeof LiveLane];

/**
 * The agent names that HOLD a lane, and which one — an ALLOWLIST, because `lifecycle.sh`'s
 * `PreToolUse:Task` branch (hooks/lifecycle.sh:108-119) records `subagent_type` verbatim for EVERY
 * subagent the session spawns and filters nothing. That is deliberate on the hook's side (it is the
 * death-notice channel for all agents, so narrowing it would blind the notices), which makes this
 * reader the only place the judgement can be made. Classifying by NEGATION — "not triage, therefore
 * task" — is what made spawning a `general-purpose`/`Explore`/user-defined agent print
 * "WORKING — a worker holds a task" over an empty tracker.
 *
 * Matched as a substring, and by BARE name, for the two ways a real worker's type reaches record 2:
 * plugin agents resolve scoped (`progress-guide:guide-worker`), while a settings-side
 * `~/.claude/agents/` copy is spawned under its bare name (README.md:113) and the hook stores
 * whichever was passed. Same rule, same two names, as `other_lane_live()` in hooks/subagent.sh:208-213
 * — the one existing allowlist over this store. The tolerance runs in the safe direction: failing to
 * recognise a real worker would report an idle tracker while one is running, which is the worse
 * error, so a near-miss name still matches. The two names do not overlap (`guide-triage-worker` does
 * not contain `guide-worker`), but triage is tested first regardless.
 */
const LANE_AGENT = {
  'guide-triage-worker': LiveLane.triage,
  'guide-worker': LiveLane.task,
} as const;

/** Which lane an agent type holds, or `null` when it is not a lane-holding worker at all. */
function laneOfAgentType(type: string): LiveLane | null {
  const name = type.toLowerCase();
  for (const [agent, lane] of Object.entries(LANE_AGENT)) {
    if (name.includes(agent)) return lane;
  }
  return null;
}

export function readLiveLane(
  root: string,
  isAlive: (pid: number) => boolean = pidAlive,
): LiveLane | null {
  const dir = join(root, '.guide');
  let names: string[];
  try {
    names = readdirSync(dir).filter(n => n.startsWith('agent-live-'));
  } catch {
    return null;
  }
  let sawTriage = false;
  let sawTask = false;
  for (const name of names) {
    let lines: string[];
    try {
      lines = readFileSync(join(dir, name), 'utf8').split('\n');
    } catch {
      continue;
    }
    const type = (lines[1] ?? '').trim();
    if (!type) continue;
    const pid = Number.parseInt(lines[3] ?? '', 10);
    if (Number.isFinite(pid) && !isAlive(pid)) continue; // stale sentinel: the owner is gone
    const lane = laneOfAgentType(type);
    if (lane === LiveLane.triage) sawTriage = true;
    else if (lane === LiveLane.task) sawTask = true;
    // no `else`: an agent this plugin did not spawn holds NEITHER lane, and reports as neither.
  }
  if (sawTask) return LiveLane.task;
  if (sawTriage) return LiveLane.triage;
  return null;
}

/** Does this process exist? Any error other than "not permitted" means it does not. Mirrors
 * `plugins/progress-guide/shared/liveness.ts`'s `pidAlive` — same probe, duplicated for the same
 * reason as the reader above. */
export function pidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as null | { code?: string })?.code === 'EPERM';
  }
}
