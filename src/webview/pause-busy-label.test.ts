import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

/**
 * THE START/PAUSE BUTTON MUST NOT NAME THE OPPOSITE ACT WHILE IT WAITS.
 *
 * Reported 2026-09-21: "when I said start working, I saw 'pausing...' on the button" — pressing
 * Start painted "Pausing…". Not a race and not a wrong flag: `setPaused` is optimistic, so
 * `lane.paused` flips on the click, which swaps WHICH button renders, while `pausedBusy` stays true
 * until the host answers. The rendered button is therefore the one for the NEXT act, and its busy
 * text has to name the act in flight — the one that just flipped the flag — not its own.
 *
 * Asserted on the source: this is a `.vue` template, and the rendered proof is the playwright run
 * against `dist/web/preview.html` (same division as `board-controls.test.ts`).
 */
const panel = readFileSync(join(__dirname, 'components', 'RightNowPanel.vue'), 'utf8');

/** The `<button>` whose `v-if`/`v-else` is the pause flag, template text and all. */
function buttonFor(marker: string): string {
  const at = panel.indexOf(marker);
  expect(at).toBeGreaterThan(-1);
  return panel.slice(at, panel.indexOf('</button>', at));
}

describe('the start/pause button while its write is in flight', () => {
  it('says "Pausing…" on the button that a pause in flight has already switched to', () => {
    // `paused` is true here, which — while busy — means the click that set it is still unanswered.
    const shown = buttonFor('v-if="props.lane.paused"');
    expect(shown).toContain("pausedBusy ? 'Pausing…'");
    expect(shown).not.toContain("'Starting…'");
    expect(shown).toContain("'Pausing the lanes");
  });

  it('says "Starting…" on the button that a start in flight has already switched to', () => {
    const shown = buttonFor('v-else');
    expect(shown).toContain("pausedBusy ? 'Starting…'");
    expect(shown).not.toContain("'Pausing…'");
    expect(shown).toContain("'Starting work");
  });

  it('keeps both faces on the same in-flight key, so neither can go stale alone', () => {
    // One key for the one host-local flag: two keys would let the two faces disagree about whether
    // anything is in flight, which is the bug above with extra steps.
    expect(panel).toContain("const pausedBusy = computed(() => isBusy(controlKey('setPaused')));");
    expect(panel.match(/pausedBusy \? 'Pausing…'/g)).toHaveLength(1);
    expect(panel.match(/pausedBusy \? 'Starting…'/g)).toHaveLength(1);
  });
});
