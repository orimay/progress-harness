/**
 * TASK REFERENCES IN PROSE ARE LINKS.
 *
 * USER REPORT, 2026-09-17: `task:<id>` is written all over the tracker's own words — a question's
 * ask, the activity feed, a work-log line, a task body — and every one of them painted as twenty
 * characters of plain text the reader had to match against a row by hand.
 *
 * All four surfaces render through `renderMarkdown`, so the link is made there and proven here:
 * the reference an open task carries becomes a button that `openTask`s it, and one no longer on
 * the Tasks tab stays unclickable rather than promising a row that cannot be painted.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { BoardTask } from '../shared/protocol.ts';
import { EMPTY_BOARD } from '../shared/empty-board.ts';

vi.stubGlobal('acquireVsCodeApi', () => ({ postMessage: () => undefined }));

const { applySnapshot, resetBoard } = await import('./board-store.ts');
const { renderMarkdown } = await import('./md.ts');
const { linkifyTaskRefs, taskRefFromEvent } = await import('./task-refs.ts');
const { activeTab, focusedTaskId, openTab } = await import('./nav.ts');

const ON_BOARD = '9k83sgv4adfljkyezuta';
const OFF_BOARD = '7mw749rdawtfvcth7tfv';

const task = (id: string, summary: string): BoardTask => ({
  id,
  ask: summary,
  summary,
  state: 'open',
});

beforeEach(() => {
  resetBoard();
  openTab('board');
  applySnapshot({ ...EMPTY_BOARD, tasks: [task(ON_BOARD, 'Linkify the board')] });
});

describe('a task reference the Tasks tab can show', () => {
  it('becomes a clickable control carrying the short id', () => {
    const html = linkifyTaskRefs(`see task:${ON_BOARD} for the rest`);
    expect(html).toContain(`data-task-ref="${ON_BOARD}"`);
    expect(html).toContain(`>task:${ON_BOARD}</button>`);
  });

  it('says where it goes before it is clicked, naming the task', () => {
    expect(linkifyTaskRefs(`task:${ON_BOARD}`)).toContain('Linkify the board');
  });

  it('is linked in every surface the tracker’s words are painted in', () => {
    // One renderer feeds all four: question ask, activity feed, work log line, task body.
    for (const src of [
      `Answer: see task:${ON_BOARD}.`,
      `- a bullet about task:${ON_BOARD}`,
      `# task:${ON_BOARD}`,
      `> quoted task:${ON_BOARD}`,
    ]) {
      expect(renderMarkdown(src)).toContain(`data-task-ref="${ON_BOARD}"`);
    }
  });

  it('is linked inside inline code, where workers habitually quote handles', () => {
    expect(renderMarkdown(`tracker task \`task:${ON_BOARD}\``)).toContain(
      `data-task-ref="${ON_BOARD}"`,
    );
  });
});

describe('a task reference the Tasks tab cannot show', () => {
  it('stays unclickable rather than promising a row that is not there', () => {
    const html = linkifyTaskRefs(`filed under task:${OFF_BOARD}`);
    expect(html).not.toContain('data-task-ref');
    expect(html).toContain(`task:${OFF_BOARD}`);
    expect(html).toContain('<span');
  });

  it('explains the missing link instead of leaving a bare id', () => {
    const html = linkifyTaskRefs(`task:${OFF_BOARD}`);
    expect(html).toMatch(/title="[^"]*finished, archived, or from another tracker/);
  });
});

describe('the text around a reference', () => {
  it('is left exactly as it was when there is no reference at all', () => {
    expect(linkifyTaskRefs('nothing to link here')).toBe('nothing to link here');
  });

  it('does not match a word that merely starts with task:', () => {
    expect(linkifyTaskRefs('task:done and task:9k83 are not ids')).not.toContain('data-task-ref');
  });

  it('never lets a summary close the title attribute it is quoted in', () => {
    applySnapshot({
      ...EMPTY_BOARD,
      tasks: [task(ON_BOARD, 'a "quoted" <b>summary</b>')],
    });
    const html = linkifyTaskRefs(`task:${ON_BOARD}`);
    expect(html).toContain('&quot;quoted&quot;');
    expect(html).not.toContain('<b>');
  });
});

describe('clicking one', () => {
  it('opens that task on the Tasks tab', () => {
    const button = {
      getAttribute: (name: string) => (name === 'data-task-ref' ? ON_BOARD : null),
    };
    const target = { closest: (sel: string) => (sel.includes('task-ref') ? button : null) };
    expect(taskRefFromEvent({ target } as unknown as MouseEvent)).toBe(ON_BOARD);
  });

  it('ignores a click on prose that is not a reference', () => {
    const target = { closest: () => null };
    expect(taskRefFromEvent({ target } as unknown as MouseEvent)).toBeNull();
  });

  it('lands the reader on the task, expanded and scrolled to', async () => {
    const { handleTaskRefClick } = await import('./task-refs.ts');
    const button = {
      getAttribute: (name: string) => (name === 'data-task-ref' ? ON_BOARD : null),
    };
    handleTaskRefClick({
      target: { closest: () => button },
    } as unknown as MouseEvent);
    expect(activeTab.value).toBe('tasks');
    expect(focusedTaskId.value).toBe(ON_BOARD);
  });
});

describe('the wiring', () => {
  it('hangs ONE delegated handler on the app root, because v-html carries no listener', () => {
    const app = readFileSync(join(__dirname, 'App.vue'), 'utf8');
    expect(app).toContain('handleTaskRefClick');
    expect(app).toMatch(/@click="handleTaskRefClick"/);
  });
});
