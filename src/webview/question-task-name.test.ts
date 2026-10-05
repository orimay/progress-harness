/**
 * A QUESTION CARD NAMES THE WORK IT IS ASKING ABOUT.
 *
 * USER REPORT (proto-vs-app audit, 2026-09-22): the Questions tab asked the reader to decide
 * something without ever naming it. A card identified its task as `efdqt9dq · qbyhb1i` — eight
 * characters of the task id and the question id — and carried no way into the task, so the only
 * route from "decide this" to "what is this about" was matching a hex string against the Tasks tab
 * by eye. In the design proto every row that asks for an action names the thing it acts on.
 *
 * The Vue components are not mounted here (see vitest.config.ts: they are built by the vite webview
 * config and proven in a browser against `dist/web/preview.html`). What this pins is the seam a
 * browser run cannot fail on later without somebody noticing: the title reaching the card at all,
 * the one rule for what a task is called, and a preview fixture that can actually show it.
 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { offBoardRefTitle, taskLinkTitle, taskTitleOf } from './useBoard.ts';

const root = resolve(import.meta.dirname, '../..');
const read = (rel: string): string => readFileSync(resolve(root, rel), 'utf8');

describe('what a task is called', () => {
  it('is its summary when it has one, and its full ask when it does not', () => {
    expect(taskTitleOf({ ask: 'the long body', summary: 'the short one' })).toBe('the short one');
    expect(taskTitleOf({ ask: '  the long body  ' })).toBe('the long body');
    // A summary of whitespace is not a name. It falls through to the ask rather than painting a gap.
    expect(taskTitleOf({ ask: 'the long body', summary: '   ' })).toBe('the long body');
  });

  it('is the SAME rule on a task row and on a question card', () => {
    // Both read it from `useBoard`; neither re-derives it. A task that reads one way on its own row
    // and another way where it is linked is two different things to the reader.
    expect(read('src/webview/components/TaskRow.vue')).toContain('taskTitleOf(props.task)');
    expect(read('src/webview/components/QuestionCard.vue')).toContain('taskTitleOf(props.task)');
  });
});

describe('the question card', () => {
  const card = read('src/webview/components/QuestionCard.vue');

  it('takes the task the question is parked on', () => {
    expect(card).toContain('question: BoardQuestion; task?: BoardTask');
  });

  it('prints the title in words, not only the ids', () => {
    expect(card).toContain('{{ taskName }}');
    // The ids stay — they are how a question is quoted back at an agent — but they are no longer
    // the only thing on the card that says which task this is.
    expect(card).toContain(':label="question.taskId.slice(0, 8)"');
  });

  it('opens that task, through the same navigation every other task link uses', () => {
    expect(card).toContain("import { openTask } from '../nav'");
    expect(card).toContain('@click="openTask(question.taskId)"');
    expect(card).toContain(':aria-label="`Open the task this question is about: ${taskName}`"');
  });

  it('links only when the Tasks tab can show the task', () => {
    // The same ruling as the worker-row chip and a `task:` reference in prose: a link that lands on
    // a list without the row is worse than no link.
    expect(card).toContain('v-if="onBoard"');
    expect(card).toContain(':title="offBoardRefTitle(question.taskId)"');
    // The two titles must not read alike — one promises a navigation, the other explains its absence.
    expect(offBoardRefTitle('abc123')).not.toBe(taskLinkTitle('abc123'));
    expect(offBoardRefTitle('abc123')).toContain('abc123');
  });
});

describe('the tab hands each card its task', () => {
  const tab = read('src/webview/components/QuestionsTab.vue');

  it('resolves it out of the snapshot it already has, not off a new protocol field', () => {
    expect(tab).toContain('new Map(props.snapshot.tasks.map(t => [t.id, t]))');
    expect(tab).toContain(':task="taskById.get(q.taskId)"');
    // No `taskTitle`/`taskSummary` on the wire: a task holding an open question is in state
    // `questions`, which is LIVE, so the host reads the row into `tasks` in the SAME transaction
    // that builds `questions` (`readBoard`). A second copy would only be a second thing to keep
    // in step.
    const shape = /export interface BoardQuestion \{[\s\S]*?\n\}/.exec(
      read('src/shared/protocol.ts'),
    )?.[0];
    expect(shape).toBeTruthy();
    expect(shape).not.toContain('taskSummary');
  });
});

describe('the preview fixture', () => {
  const fixture = read('src/webview/preview/snapshot.js');

  it('puts every open question on a task the fixture actually carries', () => {
    // Otherwise the preview paints a board that cannot happen — which is why it could not catch
    // this in the first place. Read the two lists back and compare them.
    const taskIds = new Set(
      [...fixture.matchAll(/^ {12}id: '([0-9a-z]{20})',$/gm)].map(m => m[1]),
    );
    const openList = fixture.slice(
      fixture.indexOf('    questions: noroot'),
      fixture.indexOf('    answeredQuestions: noroot'),
    );
    expect(openList).not.toBe('');
    const parkedOn = [...openList.matchAll(/taskId: '([0-9a-z]{20})',/g)].map(m => m[1]);
    expect(parkedOn).toHaveLength(3);
    expect(parkedOn.filter(id => !taskIds.has(id))).toEqual([]);
  });

  it('carries the three open questions its own counts tile reports', () => {
    expect(fixture).toContain('questions: 3,');
    for (const id of ['qbyhb1i', 'qn5ddje', 'qm4t0rb']) expect(fixture).toContain(`id: '${id}'`);
  });
});
