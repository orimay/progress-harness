import { describe, expect, it } from 'vitest';
import type { BoardTask } from '../shared/protocol.ts';
import {
  describeFilter,
  EMPTY_FILTER,
  filterIsActive,
  filterTaskGroups,
  matchesTask,
  tagsInTasks,
} from './task-filter.ts';
import { groupTasksForList } from './task-order.ts';

/**
 * THE READER HAS TO BE ABLE TO FIND ONE TASK IN THE LIST.
 *
 * The board painted every task the tracker holds, always, and scrolling was the only way through
 * it. What has to hold: narrowing removes rows and nothing else — the order, the headings and the
 * group a task sits under are still `task-order.ts`'s answer — and a narrowed-to-nothing list is
 * distinguishable from an empty tracker, which is the state the reader would otherwise misread.
 */

const task = (over: Partial<BoardTask> & { id: string }): BoardTask => ({
  ask: `task ${over.id}`,
  state: 'open',
  createdAt: '2026-09-01T00:00:00Z',
  ...over,
});

const ids = (groups: readonly { tasks: readonly BoardTask[] }[]): string[] =>
  groups.flatMap(g => g.tasks.map(t => t.id));

describe('a text query narrows the list to the tasks that carry the words', () => {
  it('matches the summary and the ask, case-insensitively', () => {
    const summaryHit = task({ id: 'summary', summary: 'Model picker on the Board' });
    const askHit = task({ id: 'ask', ask: 'the MODEL must be switchable mid-run' });
    const miss = task({ id: 'miss', summary: 'Lane section is unreadable', ask: 'fix the lanes' });
    const f = { ...EMPTY_FILTER, query: 'model' };
    expect(matchesTask(summaryHit, f)).toBe(true);
    expect(matchesTask(askHit, f)).toBe(true);
    expect(matchesTask(miss, f)).toBe(false);
  });

  it('matches the ask of a task triage has not summarised yet', () => {
    // Freshly captured work has no `summary` at all. Matching the summary alone would make the
    // newest task in the tracker the one hardest to find.
    const fresh = task({ id: 'fresh', ask: 'the filter bar needs a clear button' });
    expect(matchesTask(fresh, { ...EMPTY_FILTER, query: 'clear button' })).toBe(true);
  });

  it('is inert while the box holds only whitespace', () => {
    const f = { ...EMPTY_FILTER, query: '   ' };
    expect(filterIsActive(f)).toBe(false);
    expect(matchesTask(task({ id: 'any' }), f)).toBe(true);
  });
});

describe('a tag narrows to the tasks carrying it, and a second tag narrows further', () => {
  const ui = task({ id: 'ui', tags: ['ui'] });
  const both = task({ id: 'both', tags: ['ui', 'workers'] });
  const none = task({ id: 'none' });

  it('keeps only the tasks carrying the chosen tag', () => {
    const f = { ...EMPTY_FILTER, tags: ['ui'] };
    expect([ui, both, none].filter(t => matchesTask(t, f)).map(t => t.id)).toEqual(['ui', 'both']);
  });

  it('requires ALL chosen tags — chips narrow, they do not widen', () => {
    const f = { ...EMPTY_FILTER, tags: ['ui', 'workers'] };
    expect([ui, both, none].filter(t => matchesTask(t, f)).map(t => t.id)).toEqual(['both']);
  });

  it('offers each tag once, sorted, and offers none at all on an untagged tracker', () => {
    expect(tagsInTasks([both, ui, none])).toEqual(['ui', 'workers']);
    expect(tagsInTasks([none])).toEqual([]);
  });
});

describe('a creator narrows to the tasks the user filed, or to the ones Claude filed', () => {
  const mine = task({ id: 'mine', origin: 'user' });
  const claudes = task({ id: 'claudes', origin: 'claude' });
  const unmarked = task({ id: 'unmarked' });

  it('keeps only user-made tasks when the user is chosen', () => {
    const f = { ...EMPTY_FILTER, origin: 'user' as const };
    expect([mine, claudes, unmarked].filter(t => matchesTask(t, f)).map(t => t.id)).toEqual([
      'mine',
    ]);
    expect(filterIsActive(f)).toBe(true);
  });

  it("keeps only agent-made tasks when Claude is chosen, counting an unmarked task as Claude's", () => {
    const f = { ...EMPTY_FILTER, origin: 'claude' as const };
    expect([mine, claudes, unmarked].filter(t => matchesTask(t, f)).map(t => t.id)).toEqual([
      'claudes',
      'unmarked',
    ]);
  });
});

describe('narrowing removes rows from the groups the list already paints', () => {
  const tasks = [
    task({ id: 'running', state: 'in_progress', summary: 'Model picker' }),
    task({ id: 'open-a', state: 'open', summary: 'Model and effort' }),
    task({ id: 'open-b', state: 'open', summary: 'Lane section is unreadable' }),
    task({ id: 'done', state: 'done', summary: 'Model names the tracker folder' }),
  ];
  const groups = groupTasksForList(tasks);

  it('paints the whole list untouched when nothing is set', () => {
    expect(filterTaskGroups(groups, EMPTY_FILTER)).toEqual(groups);
  });

  it('keeps the state groups and their order — it only drops rows', () => {
    const kept = filterTaskGroups(groups, { ...EMPTY_FILTER, query: 'model' });
    expect(kept.map(g => g.label)).toEqual(['In progress', 'Open', 'Done']);
    expect(ids(kept)).toEqual(['running', 'open-a', 'done']);
  });

  it('drops a group the query emptied rather than painting a heading over nothing', () => {
    const kept = filterTaskGroups(groups, { ...EMPTY_FILTER, query: 'lane' });
    expect(kept.map(g => g.label)).toEqual(['Open']);
    expect(ids(kept)).toEqual(['open-b']);
  });

  it('shows one state group when one is chosen, by the key the list is already cut on', () => {
    const openKey = groups.find(g => g.label === 'Open')?.key;
    const kept = filterTaskGroups(groups, { ...EMPTY_FILTER, group: openKey ?? -1 });
    expect(kept.map(g => g.label)).toEqual(['Open']);
    expect(ids(kept)).toEqual(['open-a', 'open-b']);
  });

  it('answers with no groups at all when the filter hides everything', () => {
    // The state the Tasks tab has to tell apart from an empty tracker.
    expect(filterTaskGroups(groups, { ...EMPTY_FILTER, query: 'nothing here' })).toEqual([]);
  });
});

describe('an active filter can be said in words', () => {
  it('names every dimension that is set', () => {
    expect(
      describeFilter(
        { query: ' model ', group: 2, tags: ['ui', 'workers'], origin: 'user' },
        'Open',
      ),
    ).toBe('“model” · in Open · tagged ui + workers · made by you');
  });

  it('names only what is set', () => {
    // No verb in front of the words: the sentence each caller puts it in already carries one.
    expect(describeFilter({ ...EMPTY_FILTER, query: 'lane' })).toBe('“lane”');
    expect(describeFilter({ ...EMPTY_FILTER, group: 5 }, 'Done')).toBe('in Done');
  });

  it('says nothing when nothing is set', () => {
    expect(describeFilter(EMPTY_FILTER)).toBe('');
    expect(filterIsActive(EMPTY_FILTER)).toBe(false);
  });
});
