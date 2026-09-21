/**
 * A WORKER ROW'S TASK: SHOWN ALWAYS, LINKED ONLY WHEN THE LINK LEADS SOMEWHERE.
 *
 * USER REPORT, 2026-09-19: rows linked tasks that are not on the Tasks tab, and the task the
 * tracker marks in progress was not among them. The tab paints `snapshot.tasks` — this folder's
 * LIVE tasks — so a task the worker has finished, or one from another tracker entirely, cannot be
 * shown there and must not be offered as a link. The same report: the task is often not visible on
 * the row at all, and asked for it to sit at the right of the worker and its status, or wrap.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { offBoardTaskTitle, taskLinkTitle } from './useBoard.ts';

const panel = readFileSync(join(__dirname, 'components/RightNowPanel.vue'), 'utf8');

describe('the task chip on a worker row', () => {
  it('is a link only for a task the Tasks tab actually holds', () => {
    expect(panel).toContain('v-if="a.taskId && onBoard.has(a.taskId)"');
    expect(panel).toContain('const onBoard = computed(() => new Set(props.tasks.map(t => t.id)))');
  });

  it('still names the task when the Tasks tab cannot show it, without pretending to link it', () => {
    expect(panel).toContain('v-else-if="a.taskId"');
    expect(panel).toContain(':title="offBoardTaskTitle(a.taskId)"');
    // A `<span>`, not a disabled button: nothing here is clickable, so nothing looks clickable.
    // Either quote: the slot became a template literal when it picked up `PROSE_MEASURE`.
    expect(panel).toMatch(/offBoardTask: [`']ml-auto[^`']*[`']/);
  });

  it('says why the link is missing rather than leaving a bare id', () => {
    const title = offBoardTaskTitle('abc123');
    expect(title).toContain('abc123');
    expect(title).toMatch(/finished, archived, or from another tracker/);
    // The two titles must not read alike — one promises a navigation, the other explains its absence.
    expect(title).not.toBe(taskLinkTitle('abc123'));
  });

  it('sits at the right of the worker and its status, and wraps instead of vanishing', () => {
    expect(panel).toMatch(/taskLink:\s*\n?\s*[`']ml-auto/);
    expect(panel).toMatch(/worker: 'flex flex-wrap/);
  });
});
