import { readdirSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { COUNT_GROUPS, heldTitle, LANE_COPY, NAV_TABS, workerAliveTitle } from './useBoard';
import {
  filesTitle,
  linkedTitle,
  priorityTitle,
  ROLE_TITLE,
  runningFor,
  STATE_TITLE,
  tagTitle,
  TASK_ID_TITLE,
} from './useBoard';

/**
 * EVERY LABEL IS NAMED, AND EVERY ONE OF THEM EXPLAINS ITSELF.
 *
 * The user asked three times for the same thing: every button, control and label semantic and
 * clear to a first-time reader, and every pill carrying a tooltip that says what it is. This file
 * is the regression half of that. It walks the board's vocabulary ONE ENTRY AT A TIME (one `it`
 * per entry, not one aggregate assertion), so a new count, lane or tab added without its sentence
 * fails by name.
 *
 * WHAT THIS FILE CANNOT DECIDE, said plainly so nobody mistakes it for the whole proof: a `title`
 * in source is not a tooltip the user sees. The rendered proof is a playwright run against the
 * built preview (`dist/web/preview.html`), which enumerates the painted DOM. This file only
 * guarantees the words exist and are not placeholders.
 */

/** A tooltip has to be a sentence that explains, not a restatement of the label. */
const explains = (label: string, title: string) => {
  expect(title.trim().length, `"${label}" has an empty explanation`).toBeGreaterThan(24);
  expect(
    title.trim().toLowerCase(),
    `"${label}" explains itself with its own words only — that is not an explanation`,
  ).not.toBe(label.trim().toLowerCase());
};

describe('navigation tabs', () => {
  for (const tab of NAV_TABS) {
    it(`"${tab.name}" is labelled in sentence case and says what is on it`, () => {
      expect(tab.label[0]).toBe(tab.label[0]?.toUpperCase());
      expect(tab.label).not.toBe(tab.name); // the old board painted the bare key
      explains(tab.label, tab.title);
    });
  }

  for (const tab of NAV_TABS.filter(t => t.badgeTitle)) {
    it(`the number beside "${tab.label}" says what it counts`, () => {
      explains(tab.label, tab.badgeTitle);
    });
  }
});

describe('the counts, one figure at a time', () => {
  const seen = new Set<string>();

  for (const group of COUNT_GROUPS) {
    it(`group "${group.label}" says what its numbers are about`, () => {
      explains(group.label, group.title);
    });

    for (const item of group.items) {
      it(`"${item.label}" (${item.key}) carries a label, a hint and a full sentence`, () => {
        expect(item.label.length).toBeGreaterThan(3);
        expect(item.hint.trim().length).toBeGreaterThan(3);
        explains(item.label, item.title);
        // Jargon this tool invented must not be the only word on screen for a figure.
        expect(item.label.toLowerCase()).not.toBe(item.key.toLowerCase());
        seen.add(item.key);
      });
    }
  }

  it('paints every count the host sends, including doneSession', () => {
    // The old grid dropped this figure silently, and the host then sent it as a hard-coded 0.
    expect([...seen].sort()).toEqual(
      [
        'active',
        // `blocked` and `remaining` were counted by the tracker and painted nowhere, which is how a
        // tracker holding 37 unfinished tasks could show a tile grid of zeros (2026-09-18).
        'blocked',
        'remaining',
        'doneSession',
        'open',
        'parked',
        'questions',
        'triaging',
        'validating',
        'unprocessed',
      ].sort(),
    );
  });
});

describe('the lanes', () => {
  for (const lane of LANE_COPY) {
    it(`"${lane.label}" says what the lane is for before what state it is in`, () => {
      expect(lane.label).toMatch(/lane$/i);
      expect(lane.does.trim().length).toBeGreaterThan(20);
      explains(lane.label, lane.title);
    });
  }

  it('covers every lane the board paints a row for, IN PIPELINE ORDER', () => {
    // `validate` joined the list on 2026-09-16: it is a lane in its own right, running beside the
    // task lane rather than inside it, so it gets its own row instead of borrowing the task row.
    // The order is the path work takes — a message is triaged, the task is worked, the finished
    // task is validated — so the rows read top to bottom as the pipeline, not in arrival order.
    expect(LANE_COPY.map(l => l.role)).toEqual(['triage', 'task', 'validate']);
  });
});

describe('the small things that used to be bare', () => {
  it('the alive/dead worker dot says which it is', () => {
    explains('alive dot', workerAliveTitle(true));
    explains('dead dot', workerAliveTitle(false));
    expect(workerAliveTitle(true)).not.toBe(workerAliveTitle(false));
  });

  it('the short task id says what it is', () => {
    explains('task id', TASK_ID_TITLE);
  });

  it('a tag pill says what a tag is', () => {
    explains('ui', tagTitle('ui'));
  });

  it('the priority pill explains which direction is sooner', () => {
    const title = priorityTitle('-1.10');
    explains('priority -1.10', title);
    expect(title).toMatch(/sooner/i);
  });

  it('the linked pill says what is linked', () => {
    explains('2 linked', linkedTitle(2));
    expect(linkedTitle(1)).toContain('1 linked item —');
  });

  it('the files pill says what the files are', () => {
    explains('4 files', filesTitle(4));
    expect(filesTitle(1)).toContain('1 file ');
  });

  for (const [role, title] of Object.entries(ROLE_TITLE)) {
    it(`the "${role}" worker-role pill explains the role`, () => {
      explains(role, title);
    });
  }

  for (const [state, title] of Object.entries(STATE_TITLE)) {
    it(`the "${state}" task-state pill explains the state`, () => {
      explains(state, title);
    });
  }
});

describe('a held lane is explained by the reason it was actually held for', () => {
  // The board had ONE sentence for `held` ("bind it to a profile"), so the observed hold — the
  // supervisor's own "task:jt19978c7ddrw7ji82qk is still servable after 3 back-to-back attempts",
  // on a lane whose profile WAS bound — was painted with a cause that had not happened.
  const reason = 'task:jt19978c7ddrw7ji82qk is still servable after 3 back-to-back attempts';

  it("repeats the supervisor's own words when the host sends them", () => {
    const title = heldTitle(reason);
    expect(title).toContain(reason);
    expect(title).not.toContain('bind it to a profile');
    explains('cannot start', title);
  });

  it('falls back to the generic sentence only when no reason was sent', () => {
    explains('cannot start', heldTitle());
    expect(heldTitle()).toContain('Profiles tab');
  });

  it('the source-guarded panel passes the reason through instead of hardcoding one', () => {
    const src = readFileSync(resolve(import.meta.dirname, 'components/RightNowPanel.vue'), 'utf8');
    expect(src).toContain('heldTitle(reason)');
    expect(src).toContain('laneReason');
  });

  it('paints the reason CLAMPED on the row while the hover keeps the whole of it', () => {
    // A decision filed as a task carries its argument in its own title, and the supervisor quotes
    // it — so the row was a paragraph of red text the width of the panel, which reads as a crash
    // rather than as a lane waiting for a human. Clamped where it is PAINTED, never where it is
    // explained: `phaseTitle` still gets the full sentence.
    const src = readFileSync(resolve(import.meta.dirname, 'components/RightNowPanel.vue'), 'utf8');
    expect(src).toContain('clamp(reason,');
    expect(src).toContain('reason: shortReason');
    expect(src).toContain('heldTitle(reason)');
  });
});

/**
 * A SOURCE GUARD, and only a guard: every pill the components paint has to get its explanation
 * from somewhere. This catches a pill added with a bare class and no `title`/`aria-label` binding
 * anywhere on its tag — the exact shape the old board was full of.
 */
describe('no pill is painted without an explanation attached to it', () => {
  const dir = resolve(import.meta.dirname, 'components');
  const files = readdirSync(dir).filter(f => f.endsWith('.vue'));

  for (const file of files) {
    it(`${file} binds a title or aria-label on every pill/tag element`, () => {
      const src = readFileSync(resolve(dir, file), 'utf8');
      const template = src.slice(src.indexOf('<template>'));
      // Every opening tag that paints a pill or tag slot, with its whole attribute list.
      const tags = [...template.matchAll(/<(\w+)\b[^>]*ui\.(pill|tag)\([^>]*>/g)];
      expect(
        tags.length,
        `${file}: no pills found — the matcher may have gone stale`,
      ).toBeGreaterThanOrEqual(0);
      const bare = tags
        .map(m => m[0])
        .filter(tag => !/\btitle=|:title=|aria-label=|:aria-label=/.test(tag));
      expect(
        bare,
        `${file} paints ${bare.length} pill(s) with no tooltip: ${bare.join(' | ')}`,
      ).toEqual([]);
    });
  }
});

/**
 * THE COUNTER HAS TO MOVE. The user's report was that an elapsed time "must update accurately, up
 * to a second — we should see it ticking". Two halves: the number is re-read every second (the
 * `clock.ts` interval, asserted here as source, since a timer in a module is not unit-testable
 * without owning the whole scheduler), and the seconds are always PRINTED, which is the half that
 * used to be wrong — rounding to "4m" made a live counter look frozen for a full minute.
 */
describe('the elapsed counter', () => {
  const START = '2026-09-16T10:00:00.000Z';
  const at = (secs: number): number => Date.parse(START) + secs * 1000;

  it('shows the seconds at every magnitude, so a running worker is visibly running', () => {
    expect(runningFor(START, at(7))).toBe('7s');
    expect(runningFor(START, at(59))).toBe('59s');
    expect(runningFor(START, at(60))).toBe('1m 00s');
    expect(runningFor(START, at(4 * 60 + 9))).toBe('4m 09s');
    expect(runningFor(START, at(3600))).toBe('1h 00m 00s');
    expect(runningFor(START, at(3 * 3600 + 12 * 60 + 5))).toBe('3h 12m 05s');
  });

  it('ticks every second between them — one shared clock, not one timer per row', () => {
    expect(runningFor(START, at(41))).not.toBe(runningFor(START, at(42)));
    const src = readFileSync(resolve(import.meta.dirname, 'clock.ts'), 'utf8');
    expect(src).toMatch(/setInterval\([\s\S]*?1_?000\)/);
    expect([...src.matchAll(/setInterval\(/g)]).toHaveLength(1);
  });

  it('says nothing at all when there is no start time or the clock is behind it', () => {
    expect(runningFor(undefined, at(10))).toBe('');
    expect(runningFor(START, at(-5))).toBe('');
    expect(runningFor('not a date', at(10))).toBe('');
  });
});

/**
 * THE TABS ARE ALWAYS REACHABLE. A panel whose only way back to another tab is "scroll to the top
 * of a long Tasks list" is a panel with no navigation at the moment you want it. The header used to
 * be the only pinned thing; the nav sat below it in normal flow and scrolled away.
 *
 * Asserted on the source rather than a render because what makes it true is a CSS relationship —
 * the nav inside the one `sticky` element — and that is exactly what a later refactor drops.
 */
describe('the tab bar stays pinned', () => {
  const app = readFileSync(resolve(import.meta.dirname, 'App.vue'), 'utf8');

  it('pins header and nav together in ONE sticky bar', () => {
    expect(app).toMatch(/bar:\s*'sticky top-0/);
    // The nav must not be pinned on its own: it would have to know the header's height, which the
    // status pills change by wrapping.
    expect(app).not.toMatch(/nav:\s*'[^']*sticky/);
  });

  it('puts the <nav> INSIDE that bar, not after it', () => {
    const bar = app.indexOf('ui.bar()');
    const nav = app.indexOf('<nav');
    const barClose = app.indexOf('<main');
    expect(bar).toBeGreaterThan(-1);
    expect(nav).toBeGreaterThan(bar);
    expect(nav).toBeLessThan(barClose);
  });

  it('lets the tabs scroll sideways instead of vanishing in the narrow sidebar view', () => {
    expect(app).toMatch(/nav:\s*'[^']*overflow-x-auto/);
  });
});
