/**
 * THE WORKER DOT UNDER SUPERVISION IS VIOLET.
 *
 * The lane pill and its status line already paint violet while the supervisor is looking at a
 * quiet worker, but the worker's own dot — the first thing the eye lands on in that row — stayed
 * alive-green, so the row being judged looked like every other working row. Reported 2026-09-21.
 *
 * Read off the component source, like the other panel rules here: the colour is a variant, and a
 * variant is only correct if the call site actually passes it.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { STATUS_DOT } from './status-palette.ts';
import { workerAliveTitle } from './useBoard.ts';

const panel = readFileSync(join(__dirname, 'components/RightNowPanel.vue'), 'utf8');

describe('the worker dot on a supervised lane', () => {
  it('has a violet variant, declared after `alive` so its colour wins the merge', () => {
    expect(STATUS_DOT.supervised).toBe('bg-violet-400');
    expect(panel).toMatch(/supervised: \{\s*true: \{ dot: STATUS_DOT\.supervised \}/);
    expect(panel.indexOf('dot: STATUS_DOT.active')).toBeLessThan(
      panel.indexOf('dot: STATUS_DOT.supervised'),
    );
  });

  it('is passed the lane supervision at the worker row, not left to the default', () => {
    expect(panel).toContain(':class="ui.dot({ alive: a.alive, supervised: !!l.supervision })"');
    expect(panel).toContain('supervised: false');
  });

  it('says on hover that the lane is still working and somebody is watching HOW', () => {
    const title = workerAliveTitle(true, true);
    expect(title).not.toBe(workerAliveTitle(true));
    expect(title).toMatch(/supervisor/i);
    expect(title).toMatch(/still working/i);
  });

  it('does not claim a dead worker is running just because it was being watched', () => {
    expect(workerAliveTitle(false, true)).toMatch(/exited/);
  });
});
