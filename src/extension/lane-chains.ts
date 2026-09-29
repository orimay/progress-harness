/**
 * ── ONE ORDERED CHAIN PER LANE: READING IT, AND BRINGING THE OLD SETTINGS FORWARD ───────────────
 *
 * USER RULING, 2026-09-24: "each lane should have its own set of profile/model fallbacks … Triage
 * lane: work/sonnet-5, personal/sonnet-5, opencode/big-pickle, opencode/muse-spark-1.3. Of course,
 * via a nice UI. Then we don't need complex fallback editor. And we can disable profiles or these
 * rows individually, just causing them to fallback rather than disappear."
 *
 * Pure and `vscode`-free, exactly like `assignments.ts` next to it: the host reads
 * `progressHarness.laneChains` (and, once, the settings it replaces) and hands the raw values in,
 * so what a stored chain MEANS is assertable without an editor.
 *
 * Two things live here and nothing else:
 *
 *  1. WHAT A STORED CHAIN IS. Anything that is not a step is dropped as it is read, and a step with
 *     no model is dropped with it — user ruling, 2026-09-24: "Must be no preselected model on
 *     account, user must always pick manually, then it is saved." Filling that gap from a roster's
 *     head is what once ran three lanes on an account and model nobody had chosen.
 *
 *  2. THE ONE-TIME MIGRATION off `progressHarness.roles` + `progressHarness.fallbacks`. Nothing of
 *     the user's is destroyed: both keys are left exactly where they are and simply stop being
 *     read, so a chain that migrated wrong can be compared against what it came from.
 */
import type {
  FallbackRule,
  LaneChain,
  LaneRole,
  LaneStep,
  Profile,
  RoleBinding,
  WorkerRole,
} from '../shared/protocol.ts';
import { modelFor } from './assignments.ts';

/** How long a migrated chain may get. The old graph's own bound, carried over so a rule loop that
 *  the walk used to catch becomes a chain that stops at the same place rather than one that fills
 *  the settings file. */
export const MAX_MIGRATED_STEPS = 8;

function isStep(v: unknown): v is LaneStep {
  const s = v as LaneStep;
  return (
    !!s &&
    typeof s.profile === 'string' &&
    s.profile !== '' &&
    typeof s.model === 'string' &&
    s.model !== '' &&
    // Effort level names are the backend's own (claude `--effort`, opencode `--variant`), so the
    // only thing to check is that a stored one is a string. An empty one is no effort rather than
    // a broken row: it costs the reader nothing and dropping the row would lose an account and a
    // model the user did pick.
    (s.effort === undefined || typeof s.effort === 'string') &&
    (s.off === undefined || typeof s.off === 'boolean')
  );
}

const ROLES: LaneRole[] = ['triage', 'task', 'validate', 'judge', 'mcp'];

function isRole(v: unknown): v is LaneRole {
  return ROLES.includes(v as LaneRole);
}

/**
 * WHAT THE USER WROTE, AND NOTHING ELSE — the stored value read into chains.
 *
 * A row that is not a step is not a step: it is dropped rather than repaired, because every repair
 * available here would be this module choosing an account or a model on the user's behalf. One
 * chain per role at most; a second chain for the same role is the older of the two and is ignored.
 */
export function readLaneChains(raw: unknown): LaneChain[] {
  if (!Array.isArray(raw)) return [];
  const byRole = new Map<LaneRole, LaneStep[]>();
  for (const entry of raw) {
    const chain = entry as LaneChain;
    if (!chain || !isRole(chain.role) || byRole.has(chain.role)) continue;
    const steps = Array.isArray(chain.steps) ? chain.steps.filter(isStep) : [];
    byRole.set(
      chain.role,
      steps.map(s => ({
        profile: s.profile,
        model: s.model,
        ...(s.effort ? { effort: s.effort } : {}),
        ...(s.off ? { off: true } : {}),
      })),
    );
  }
  return [...byRole].map(([role, steps]) => ({ role, steps }));
}

/** One lane's steps — empty for a lane with no chain, which is a lane left unrun. */
export function stepsFor(
  chains: readonly LaneChain[],
  role: LaneRole,
): LaneStep[] {
  return chains.find(c => c.role === role)?.steps ?? [];
}

/** The chains with `role`'s steps replaced. Roles keep their order and a lane that had no chain
 *  gains one, so every writer here goes through the same shape. */
export function withSteps(
  chains: readonly LaneChain[],
  role: LaneRole,
  steps: LaneStep[],
): LaneChain[] {
  const next = chains.map(c => (c.role === role ? { role, steps } : c));
  return next.some(c => c.role === role) ? next : [...next, { role, steps }];
}

/** Lift the step at `from` and drop it in at `to`, both positions in the lane's own list. An index
 *  the chain does not have leaves it untouched — a stale click must never reorder something else. */
export function moveStep(
  steps: readonly LaneStep[],
  from: number,
  to: number,
): LaneStep[] {
  if (
    from < 0 ||
    from >= steps.length ||
    to < 0 ||
    to >= steps.length ||
    from === to
  )
    return [...steps];
  const next = [...steps];
  const [lifted] = next.splice(from, 1);
  next.splice(to, 0, lifted);
  return next;
}

/**
 * ── THE ONE-TIME MIGRATION ──────────────────────────────────────────────────────────────────────
 *
 * Step 0 is the lane's old binding; every later step is the old fallback graph walked from that
 * pair, in the order `ruleFor` read it (a rule naming a model outranks the profile-wide one), with
 * the same loop guard and the same bound. So a user who had configured a chain of stand-ins keeps
 * exactly the chain they had, now written where they can see and reorder it.
 *
 * A BINDING WITH NO MODEL CONTRIBUTES NO STEP, and the walk then starts from nothing: there is no
 * pair to look a rule up by, and inventing one would re-create the preselected-model bug this
 * migration is carrying its own ruling past.
 */
export function migrateLaneChains(opts: {
  roles: readonly RoleBinding[];
  fallbacks: readonly FallbackRule[];
  profiles: readonly Profile[];
  allRoles: readonly WorkerRole[];
  defaultModel: string;
}): LaneChain[] {
  const byName = new Map(opts.profiles.map(p => [p.name, p]));
  // Most specific first, the order `ruleFor` looks a rule up in.
  const rules = [...opts.fallbacks].sort(
    (a, b) => (b.fromModel ? 1 : 0) - (a.fromModel ? 1 : 0),
  );
  const ruleFor = (profile: string, model: string): FallbackRule | undefined =>
    rules.find(r => r.from === profile && r.fromModel === model) ??
    rules.find(r => r.from === profile && !r.fromModel);

  return opts.allRoles.map(role => {
    const binding = opts.roles.find(r => r.role === role);
    const steps: LaneStep[] = [];
    // `off` was the old "leave this lane unrun", and a binding with no model never ran either.
    if (!binding || binding.profile === 'off' || !binding.model)
      return { role, steps };
    const head = byName.get(binding.profile);
    if (!head) return { role, steps };
    let from = head;
    let model = modelFor(head, binding.model, opts.defaultModel);
    const seen = new Set([`${from.name}\u0000${model}`]);
    steps.push({
      profile: from.name,
      model,
      ...(binding.effort ? { effort: binding.effort } : {}),
    });
    for (let hop = 0; hop < MAX_MIGRATED_STEPS; hop++) {
      const rule = ruleFor(from.name, model);
      if (!rule) break;
      const target = byName.get(rule.to);
      // A rule naming an account that is gone, or crossing backends without naming a model, is a
      // rule the old walk refused to follow. It becomes no step rather than a step that cannot run.
      if (!target) break;
      if (!rule.toModel && target.backend !== from.backend) break;
      const targetModel = modelFor(target, rule.toModel, opts.defaultModel);
      const pair = `${target.name}\u0000${targetModel}`;
      if (seen.has(pair)) break;
      seen.add(pair);
      steps.push({
        profile: target.name,
        model: targetModel,
        ...(rule.effort ? { effort: rule.effort } : {}),
      });
      from = target;
      model = targetModel;
    }
    return { role, steps };
  });
}
