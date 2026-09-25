/**
 * Which profile, model and effort each lane's NEXT worker runs with, resolved from plain data.
 *
 * Pure on purpose: the extension host reads the settings (`progressHarness.profiles` /
 * `laneChains`) and hands them in, so the resolution itself is testable without `vscode`. That
 * matters because this function is the whole of "switch the model at runtime": it is called INSIDE
 * each lane's spawn callback (see `buildHarnessContext` in `index.ts`), so every worker is started
 * from the chain as it reads at that instant. A worker already running is untouched — its model is
 * already on its command line — which is exactly the pause semantics the Board states on screen,
 * for the same underlying reason.
 *
 * WHAT THIS RESOLVES IS STEP 0 AND ONLY STEP 0 — the pair the lane WANTS to run. Whether it can is
 * a different question with a different answer every minute (a cap, a switch, an expired token),
 * and it is asked by `pickFor` in `session-limit.ts` over the whole chain at the moment of the
 * spawn. Resolving a later step here would answer it hours early and silently.
 */
import type { LaneChain, LaneRole, Profile, WorkerRole } from '../shared/protocol.ts';
import type { WorkerAssignment } from './harness.ts';
import { stepsFor } from './lane-chains.ts';

export interface AssignmentInputs<R extends LaneRole = WorkerRole> {
  profiles: Profile[];
  /** `progressHarness.laneChains`, already read (`readLaneChains`). */
  chains: LaneChain[];
  /** Roles to resolve, in the host's order. */
  allRoles: R[];
  /** Model used when the step's own model is not one this profile offers. */
  defaultModel: string;
}

export function resolveAssignments<R extends LaneRole = WorkerRole>(
  input: AssignmentInputs<R>,
): Partial<Record<R, WorkerAssignment<R>>> {
  const byName = new Map(input.profiles.map(p => [p.name, p]));
  const resolved: Partial<Record<R, WorkerAssignment<R>>> = {};
  for (const role of input.allRoles) {
    // AN EMPTY CHAIN IS A LANE LEFT UNRUN, and so is one whose first step names an account that is
    // no longer configured. Both used to be spelled `profile: 'off'`; neither is filled in from
    // anywhere here — user ruling, 2026-09-24: "Must be no preselected model on account, user must
    // always pick manually, then it is saved." A step with no model never reaches this function at
    // all: `readLaneChains` drops it as it reads it.
    const step = stepsFor(input.chains, role)[0];
    if (!step) continue;
    const profile = byName.get(step.profile);
    if (!profile) continue;
    resolved[role] = {
      role,
      profile,
      model: modelFor(profile, step.model, input.defaultModel),
      ...(step.effort ? { effort: step.effort } : {}),
    };
  }
  return resolved;
}

/**
 * WHICH MODEL A PROFILE ACTUALLY RUNS for a wanted id — the one rule, so nothing re-derives it.
 *
 * A wanted model is honoured when the profile offers it, or offers no list at all: the CLI's live
 * roster is the real gate and it is wider than the stored one. Anything else falls to the profile's
 * own first model, then to the caller's default. Exported because the session-limit stand-in
 * (`session-limit.ts`) resolves a model for a DIFFERENT profile than the one the lane is bound to,
 * and a second copy of this rule is a second rule that drifts.
 */
export function modelFor(
  profile: Profile,
  wanted: string | undefined,
  defaultModel: string,
): string {
  if (wanted && (profile.models.includes(wanted) || !profile.models.length)) return wanted;
  return profile.models[0] ?? defaultModel;
}
