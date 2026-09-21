/**
 * Which profile, model and effort each lane's NEXT worker runs with, resolved from plain data.
 *
 * Pure on purpose: the extension host reads the settings (`progressHarness.profiles` / `roles` /
 * `activeProfile`) and hands them in, so the resolution itself is testable without `vscode`. That
 * matters because this function is the whole of "switch the model at runtime": it is called INSIDE
 * each lane's spawn callback (see `buildHarnessContext` in `index.ts`), so every worker is started
 * from the binding as it reads at that instant. A worker already running is untouched — its model
 * is already on its command line — which is exactly the pause semantics the Board states on
 * screen, for the same underlying reason.
 */
import type { Profile, RoleBinding, WorkerRole } from '../shared/protocol.ts';
import type { WorkerAssignment } from './harness.ts';

export interface AssignmentInputs {
  profiles: Profile[];
  roles: RoleBinding[];
  /** `progressHarness.activeProfile` — the fallback for a role with no binding of its own. */
  activeProfile?: string;
  /** Roles to resolve, in the host's order. */
  allRoles: WorkerRole[];
  /** Model used when neither the binding nor the profile names one. */
  defaultModel: string;
}

export function resolveAssignments(
  input: AssignmentInputs,
): Partial<Record<WorkerRole, WorkerAssignment>> {
  const byName = new Map(input.profiles.map(p => [p.name, p]));
  const resolved: Partial<Record<WorkerRole, WorkerAssignment>> = {};
  for (const role of input.allRoles) {
    const binding = input.roles.find(r => r.role === role);
    // A BINDING WITH NO MODEL IS NOT RUNNABLE. Picking an account on the Profiles tab writes the
    // profile alone (see `profileIntent`), and filling the gap in here with the head of the roster
    // would be this host choosing the model — the next worker would start spending on a model
    // nobody picked. The lane stays unrun, exactly as `off` does, until the user picks one.
    if (binding?.profile && !binding.model) continue;
    // oxlint-disable-next-line typescript/prefer-nullish-coalescing -- `||` is the point here: an EMPTY string (or 0) falls back too, which `??` would keep.
    const profileName = binding?.profile || input.activeProfile || input.profiles[0]?.name;
    if (!profileName) continue;
    const profile = byName.get(profileName);
    if (!profile) continue;
    resolved[role] = {
      role,
      profile,
      model: modelFor(profile, binding?.model, input.defaultModel),
      effort: binding?.effort,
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
