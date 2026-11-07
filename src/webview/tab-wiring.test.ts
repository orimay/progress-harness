import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { TAB_NAMES } from './nav.ts';
import { NAV_TABS } from './useBoard.ts';

/**
 * A TAB EXISTS IN THREE PLACES AT ONCE — the name, the strip entry that paints it, and the
 * component the shell swaps in. Two out of three is a tab that cannot be opened, or a button that
 * opens nothing, and neither shows up in a type error: `TAB_COMPONENTS` is `Record<TabName,
 * unknown>` in a template this suite does not mount.
 */
const app = readFileSync(new URL('./App.vue', import.meta.url), 'utf8');

describe('every tab is wired end to end', () => {
  for (const name of TAB_NAMES) {
    it(`"${name}" has a strip entry and a component`, () => {
      expect(NAV_TABS.map(t => t.name)).toContain(name);
      expect(app).toMatch(new RegExp(`\\n\\s*${name}: \\w+,`));
    });
  }

  it('paints the tabs by relevance to the reader, with no Flow entry — Flow sits on the Board', () => {
    expect(NAV_TABS.map(t => t.name)).toEqual([
      'board',
      'questions',
      'answers',
      'findings',
      'tasks',
      'all',
      'guidance',
      'recipes',
      'skills',
      'profiles',
    ]);
  });

  it('strips nothing from the shell that the names do not know about', () => {
    const mapped = [...app.matchAll(/^\s{4}(\w+): \w+Tab,$/gm)].map(m => m[1]);
    expect(mapped.sort()).toEqual([...TAB_NAMES].sort());
  });
});
