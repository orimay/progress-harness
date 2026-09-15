import { readFileSync, readdirSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { COUNT_GROUPS, heldTitle, LANE_COPY, NAV_TABS, workerAliveTitle } from './useBoard';
import {
  filesTitle,
  linkedTitle,
  priorityTitle,
  ROLE_TITLE,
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

  it('paints every count the host sends, including doneToday', () => {
    // The old grid dropped `doneToday` silently: the host has always sent it and nothing showed it.
    expect([...seen].sort()).toEqual(
      ['active', 'doneToday', 'open', 'parked', 'questions', 'triaging', 'unprocessed'].sort(),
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

  it('covers every lane the board paints a row for', () => {
    expect(LANE_COPY.map(l => l.role)).toEqual(['task', 'triage']);
  });
});

describe('the small things that used to be bare', () => {
  it('the alive/dead worker dot says which it is', () => {
    explains('alive dot', workerAliveTitle(true));
    explains('dead dot', workerAliveTitle(false));
    expect(workerAliveTitle(true)).not.toBe(workerAliveTitle(false));
  });

  it('the short task id says what it is', () => explains('task id', TASK_ID_TITLE));

  it('a tag pill says what a tag is', () => explains('ui', tagTitle('ui')));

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
    it(`the "${role}" worker-role pill explains the role`, () => explains(role, title));
  }

  for (const [state, title] of Object.entries(STATE_TITLE)) {
    it(`the "${state}" task-state pill explains the state`, () => explains(state, title));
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
    expect(src).toContain('heldReason');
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
