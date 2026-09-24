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
const read = (...parts: string[]): string =>
  readFileSync(resolve(dir, ...parts), 'utf8');
const row = read('components', 'LaneStepRow.vue');
const card = read('components', 'LaneChainCard.vue');
const bindings = read('components', 'RoleBindings.vue');
const account = read('components', 'AccountRow.vue');
const groups = read('components', 'AccountGroups.vue');
const profilesTab = read('components', 'ProfilesTab.vue');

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

/**
 * ...AND THE SWITCH ITSELF HAS TO BE REACHABLE. Two switches, and only the per-row one lives on a
 * lane card — user ruling, 2026-09-22: "we need to be able to switch off the whole profile, if
 * needed, by a toggle, at any given time, then it is just skipped to a further fallback."
 *
 * MEASURED 2026-09-24: the account-wide toggle was the ONLY control that sent `setProfileEnabled`,
 * and it sat on the fallback editor the chains replaced. Deleting that editor left every account in
 * `disabledProfiles` switched off with nothing on the board able to switch it back on — the setting
 * became a one-way door, reachable only by hand-editing settings.json. So what is pinned here is
 * that SOMETHING sends the intent, and that it is the account's own row.
 */
describe('switching a whole account off and on again', () => {
  it('has a control that sends the account-wide switch', () => {
    expect(account).toContain("$emit('setEnabled', row.switchedOff)");
    expect(groups).toContain("$emit('setEnabled', {");
    expect(profilesTab).toContain("type: 'setProfileEnabled'");
    expect(profilesTab).toContain('profile: p.name');
    expect(profilesTab).toContain('enabled: p.enabled');
  });

  it('offers it as a toggle, both ways, rather than only off', () => {
    expect(account).toContain("row.switchedOff ? 'Switch on' : 'Switch off'");
    expect(account).toContain(':aria-pressed="!row.switchedOff"');
  });

  /** The wait is per account: one row waiting on the host leaves every other account's live. */
  it('waits on its own write only', () => {
    expect(account).toContain(
      "isBusy(controlKey('setProfileEnabled', profileName.value))",
    );
    expect(account).toContain(':aria-busy="enabledBusy"');
  });

  /** Switching off is not "Stop using": nothing configured is thrown away, which is the whole
   *  reason both controls exist on the same row. */
  it('says the account keeps its profile and its lane steps', () => {
    expect(account).toContain('row.switchedOff');
    expect(account).toContain('stepped over to the row below');
    expect(account).toContain('switching back on restores them');
  });
});
