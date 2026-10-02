import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { STATUS_PILL } from './status-palette.ts';

/**
 * EACH LANE SHOWS ITS OWN CHAIN, IN COLOUR.
 *
 * USER RULING, 2026-09-25: _"each lane should show personal fallback chain (up to active model),
 * showing in colors disabled, timeout (with time) and active"_ — asked for after the board named a
 * capped account but never said which account the lane had moved ON to, so the only way to know
 * what was running was to read the log.
 *
 * The host half (the walk, its stopping point, the reset time on a capped step) is pinned in
 * `session-limit.test.ts`. What is pinned here is the row: that the trace is painted at all, that
 * the three states the ruling names have three distinguishable colours, and that a capped step
 * carries its clock rather than a bare "capped".
 *
 * A SOURCE WALK, because this tree has no renderer configured (see `vitest.config.ts`).
 */
const panel = readFileSync(
  resolve(import.meta.dirname, 'components', 'RightNowPanel.vue'),
  'utf8',
);

describe('the chain on a lane row', () => {
  it('paints the trace the host sent, one chip per step', () => {
    expect(panel).toContain('props.lane.chains?.[role] ?? []');
    expect(panel).toContain('v-for="(step, i) in l.chain"');
    expect(panel).toContain("ui.chainStep({ step: step.state })");
  });

  /** The three the ruling names, each a different hue: running, out of budget, switched off. */
  it('gives active, capped and switched-off three separate colours', () => {
    expect(panel).toContain('running: { chainStep: STATUS_PILL.active }');
    expect(panel).toContain('cap: { chainStep: STATUS_PILL.blocked }');
    expect(panel).toContain('switchedOff: { chainStep: STATUS_PILL.disabled }');
    expect(new Set([STATUS_PILL.active, STATUS_PILL.blocked, STATUS_PILL.disabled]).size).toBe(3);
  });

  /** USER RULING, 2026-10-01, superseding "(with time)" of 2026-09-25: the chain is the fallback
   *  ORDER. The cap and its clock are said once, in the warning list; a capped or running chip
   *  carries its colour and the clock on hover, and no text. */
  it('prints no note on a capped or running step, and keeps the clock on hover', () => {
    expect(panel).not.toContain('function capNote(');
    expect(panel).toContain('<span v-if="step.note">');
    expect(panel).toContain("step.state === 'cap' && step.until !== undefined");
    expect(panel).toContain('<ol');
  });

  /** Naming the model is the whole point: two steps can share an account and differ only by it. */
  it('names the account and the model on every step', () => {
    expect(panel).toContain('`${step.profile} (${shortModel(step.model)})`');
    expect(panel).toContain('`${step.profile} (${step.model}). `');
  });
});
