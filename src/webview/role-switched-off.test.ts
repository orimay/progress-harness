import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

/**
 * A SWITCHED-OFF ACCOUNT IS STILL PICKABLE FOR A LANE.
 *
 * USER RULING, 2026-09-24: _"i should be able to select disabled profile. It will just cause
 * fallbacks."_ The switch (`progressHarness.disabledProfiles`) never un-picks an account — the step
 * stands, in its place in the chain, and the walk steps over it and runs what the row below names.
 * The host half of that is pinned in `session-limit.test.ts` (`why: 'switchedOff'`); what is pinned
 * here is the row, because a picker that offers an account without saying the lane will not
 * actually run as it is the confusing half of the same promise.
 *
 * A SOURCE WALK, because these are templates this tree has no renderer for (see `vitest.config.ts`)
 * and every question below is about what the template contains.
 */

const dir = import.meta.dirname;
const read = (...parts: string[]): string => readFileSync(resolve(dir, ...parts), 'utf8');
const row = read('components', 'LaneStepRow.vue');
const card = read('components', 'LaneChainCard.vue');
const bindings = read('components', 'RoleBindings.vue');

describe('a chain row on an account that is switched off', () => {
  it('offers every stored account, switched off or not', () => {
    // The option list is the profiles prop, mapped whole — no filter stands between it and the
    // picker, which is what makes a switched-off account selectable at all.
    expect(row).toContain('props.profiles.map(p => ({');
    expect(row).not.toMatch(/props\.profiles\.filter/);
  });

  it('says on the option itself what picking a switched-off account will do', () => {
    expect(row).toContain('switched off, so this lane runs its fallback');
  });

  it('marks the row whose account is switched off', () => {
    expect(row).toContain('const accountOff = computed(');
    expect(row).toContain('props.switchedOff.includes(profileName.value)');
    expect(row).toContain('stepStanding({');
  });

  it('reads the switch from the snapshot, not from a second copy of it', () => {
    expect(card).toContain(':switched-off="dev?.disabledProfiles ?? []"');
    expect(bindings).toContain(':dev="dev"');
  });
});
