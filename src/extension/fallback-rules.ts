import type { FallbackRule } from '../shared/protocol.ts';

/**
 * THE WRITE SIDE OF A FALLBACK RULE, pure and `vscode`-free so it is assertable directly (the
 * config writers in `profiles.ts` that call it import vscode and cannot be driven from a unit
 * test) — exactly the split `accounts.ts` makes between the scan and its IO.
 *
 * WHY A RULE'S TARGET MUST BE A PROFILE. `pickFor` resolves every hop against the STORED `profiles`
 * list, and a `to` that is not among them is a chain that freezes the moment it is walked: the lane
 * refuses with "its fallback names a profile that does not exist" and every fellow lane on that
 * account stops with it — measured 2026-09-24 as a week of a perfectly fine personal account
 * spending nothing while a stale `→ claude:work` rule sat next to a `profiles` list that no longer
 * had `claude:work` in it. Writing a rule can never create that state, and deleting an account can
 * never leave it behind: each is one check away, and both live here.
 */

/** Why a rule may not be written, or `undefined` when it is fine. `''` deletes a rule and names
 *  nothing, so it is always fine. */
export function ruleTargetNotIn(
  rule: { from: string; to: string },
  profileNames: readonly string[],
): string | undefined {
  if (!rule.to) return undefined;
  if (profileNames.includes(rule.to)) return undefined;
  return (
    `the rule ${rule.from} → ${rule.to} names a stand-in that is not a profile — ` +
    'add it with “Use this account” before a rule may name it'
  );
}

/** The rules that still point AT `name` as their stand-in. Non-empty means the account may not be
 *  deleted: it cannot be removed from under a chain that reaches it, or every lane on that chain
 *  falls into the "names a profile that does not exist" refusal above. */
export function rulesTargeting(rules: readonly FallbackRule[], name: string): FallbackRule[] {
  return rules.filter(r => r.to !== '' && r.to === name);
}

/** The rules whose `from` is `name` — dead the moment the account goes, because nothing can reach
 *  them then, so delete drops them with the account rather than leaving them as inert leftovers.
 *  (They are the harmless direction: an un-walked rule never freezes anything.) */
export function rulesSourcedFrom(rules: readonly FallbackRule[], name: string): FallbackRule[] {
  return rules.filter(r => r.from === name);
}