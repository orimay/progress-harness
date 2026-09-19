import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

/**
 * THE ARROW THE READER IS AIMING AT STAYS UNDER THE POINTER.
 *
 * USER REPORT, 2026-09-19: "after changing a task's priority the priority arrows temporarily
 * disappear." Both arrows share one in-flight key (they are two faces of one placement), and while
 * that was unanswered each of them painted a `·` instead of its glyph — so the control vanished
 * from under the pointer for a whole round trip, exactly when the reader was most likely to nudge
 * it again. A busy arrow now says busy without leaving its place.
 */
const source = readFileSync(new URL('./components/TaskRow.vue', import.meta.url), 'utf8');

describe('queue arrows while a move is in flight', () => {
  it('never swaps the glyph out for a placeholder', () => {
    expect(source).not.toContain("moveBusy ? '·'");
    expect(source).toContain('▲');
    expect(source).toContain('▼');
  });

  it('says it is working through the arrow itself', () => {
    expect(source).toContain('ui.moveBtn({ moving: moveBusy })');
    // Kept apart from the flat `disabled` of an arrow at the edge of its group: an arrow that is
    // waiting is dimmed and pulsing, not the same 25% ghost as one with nowhere to go.
    expect(source).toContain('cursor-progress animate-pulse');
    expect(source).toMatch(/moving: \{\s*true: \{ moveBtn:/);
  });

  it('still marks both arrows busy and disabled for the round trip', () => {
    expect(source).toContain(':disabled="!props.canMoveUp || moveBusy"');
    expect(source).toContain(':disabled="!props.canMoveDown || moveBusy"');
    expect(source.match(/:aria-busy="moveBusy"/g)).toHaveLength(2);
  });
});
