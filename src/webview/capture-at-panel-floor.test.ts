import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

/**
 * SOURCE-SHAPE GUARD: the Tasks-tab capture box lives at the FLOOR of the panel.
 *
 * User report, 2026-09-22: _"harness shouldn't have task input scrollable. Also, it could live on
 * the bottom of the panel."_ It used to be the first thing the tab painted, above the task list.
 *
 * Two halves, and the second is the one that is easy to lose. Moving the box under the list is not
 * enough on its own: the list is as long as the tracker, so a box that merely comes after it is off
 * screen from the moment there is more than a screenful of work — worse than where it started.
 * `sticky bottom-0` is what makes "at the bottom" mean the bottom of the PANEL rather than the
 * bottom of the content.
 *
 * A source-shape guard rather than a mounted test for the same reason `textbox.test.ts` is one:
 * the webview's Vue components are not rendered under the test runner (see the test config).
 */

const source = readFileSync(resolve(import.meta.dirname, 'components/TasksTab.vue'), 'utf8');
const template = source.slice(source.indexOf('<template>'));

describe('the Tasks-tab capture box', () => {
  it('is painted after the task list, not before it', () => {
    const list = template.indexOf('v-for="f in withDoneSubtasks(tree');
    const box = template.indexOf('aria-label="New task');
    expect(list).toBeGreaterThan(-1);
    expect(box).toBeGreaterThan(-1);
    expect(box).toBeGreaterThan(list);
  });

  /** The slot's own class string, not the prose around it — the comment above it names the classes
   *  on purpose, to say what each one is there for. */
  const barClasses = source.match(/^\s*'sticky bottom-0 .*',$/m)?.[0] ?? '';

  it('is pinned to the panel floor rather than left to scroll away under the list', () => {
    expect(barClasses).toMatch(/\bsticky\b/);
    expect(barClasses).toMatch(/\bbottom-0\b/);
  });

  /** `main` (App.vue) pads the tab by 16px a side. A bar that kept that padding would leave rows
   *  sliding through the gutters beside its background, and a gap under it when it comes to rest. */
  it('reaches the panel edges instead of leaving its background short', () => {
    expect(barClasses).toMatch(/-mx-4/);
    expect(barClasses).toMatch(/-mb-4/);
  });

  /** Over the rows, UNDER the header/nav bar — which is `z-10` in App.vue. On a panel too short to
   *  hold both, the tabs have to win: they are the only way off this tab. */
  it('stacks below the sticky header that holds the tabs', () => {
    const z = Number(/\bz-\[(\d+)\]/.exec(barClasses)?.[1]);
    expect(z).toBeGreaterThan(0);
    expect(z).toBeLessThan(10);
  });

  /** User report, 2026-09-26: _"task creation form should always be on the bottom, not glued to the
   *  last task when few tasks don't fill the scroll area."_ Sticky has nothing to stick against on a
   *  list too short to scroll; the auto margin in a panel-filling flex column is what does it. */
  it('rests on the panel floor when the list is too short to scroll', () => {
    expect(barClasses).toMatch(/\bmt-auto\b/);
    const app = readFileSync(resolve(import.meta.dirname, 'App.vue'), 'utf8');
    expect(app).toMatch(/page: 'min-h-screen flex flex-col /);
    expect(app).toMatch(/main: 'flex-1 /);
    expect(app).toMatch(/floor: \{\s*true: \{ main: 'flex flex-col' \}/);
    expect(app).toContain(`ui.main({ floor: activeTab === 'tasks' })`);
  });
});
