import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

/**
 * SOURCE-SHAPE GUARD: a task card's controls never paint over the sticky capture bar.
 *
 * User report, 2026-10-01: _"Priority arrows started popping over everything. z-index issues?"_ The
 * card's control columns are `relative z-10` (above the header button's stretched `::after`), and
 * with no stacking context of their own on the card they ranked against the whole tab — above the
 * capture bar's `z-[5]`, so the arrows and play/check/pause buttons showed through it as the list
 * scrolled under.
 *
 * Source-shape for the same reason `capture-at-panel-floor.test.ts` is: the webview's Vue
 * components are not rendered under the test runner.
 */

const dir = import.meta.dirname;
const row = readFileSync(resolve(dir, 'components/TaskRow.vue'), 'utf8');
const tab = readFileSync(resolve(dir, 'components/TasksTab.vue'), 'utf8');

const slot = (name: string) => row.match(new RegExp(`^\\s*${name}: '([^']*)',$`, 'm'))?.[1] ?? '';
const zOf = (classes: string) => {
  const m = /(?:^|\s)z-(?:\[(\d+)\]|(\d+))(?:\s|$)/.exec(classes);
  return m ? Number(m[1] ?? m[2]) : 0;
};

describe('task-card controls under the capture bar', () => {
  const bar = tab.match(/^\s*'sticky bottom-0 [^']*',$/m)?.[0] ?? '';

  it('the card confines its controls to a stacking context of its own', () => {
    expect(slot('card').split(/\s+/)).toContain('isolate');
  });

  it('the controls still rise above the header button inside the card', () => {
    expect(zOf(slot('moveCol'))).toBeGreaterThan(0);
    expect(zOf(slot('stateCol'))).toBeGreaterThan(0);
  });

  it('the capture bar outranks the card itself', () => {
    expect(zOf(bar)).toBeGreaterThan(zOf(slot('card')));
  });
});
