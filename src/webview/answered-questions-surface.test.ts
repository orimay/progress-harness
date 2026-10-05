import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { DateTime, RecordId } from 'surrealdb';
import { describe, expect, it } from 'vitest';
import { EMPTY_BOARD } from '../shared/empty-board.ts';
import type { TaskRecord } from '../tracker/db/schema.ts';
import { foldAnsweredByUser } from '../tracker/db/tasks.ts';
import { ANSWERED_PAGE_SIZE, answeredNewestFirst, NAV_TABS, pageOf, tabBadge } from './useBoard.ts';

/**
 * THE BOARD SHOWS CLAUDE'S ANSWERS TO THE USER, AND NOT THE USER'S OWN ANSWERS BACK AT THEM.
 *
 * SUPERSEDED IN PART, user 2026-10-05 (msg:vv39y7eogv7rn3jdbr70): _"questions section should have
 * my answered questions in desc datetime order"_. The user's answered questions are back on the
 * Questions tab, read-only, newest answer first. What stays gone is the ACKNOWLEDGE flow the
 * 2026-09-22 complaint was about.
 *
 * USER, 2026-09-22: _"On harness I see questions that I answered. I was expecting to see (and
 * acknowledge) YOUR ANSWERS TO MY QUESTIONS, not the other way round. … I don't need to see what
 * I answered here, and don't need to acknowledge that. I should still be able to see/adjust my
 * responses on tasks (per task)."_
 *
 * This file used to pin the OPPOSITE — it existed to stop anyone dropping the answered-questions
 * list from the host projection. That list is what the user was complaining about, so the guard is
 * inverted rather than deleted: the same four seams are checked, and each one now has to be
 * ABSENT. Without this, the list comes back the next time somebody reads the old docstrings.
 *
 * WHAT IS NOT TOUCHED is the tracker's own question lifecycle. `{"page":"question", …,
 * "acknowledge": true}`, `listAnsweredUnacknowledgedQuestions` and `acknowledgeQuestion` are agent
 * and terminal surfaces; the user only stopped wanting the list on the board. That half is pinned
 * below, and proved for real by `src/tracker/acknowledge-question.test.ts`.
 *
 * The Vue components are not mounted here on purpose (see vitest.config.ts: the webview is built by
 * the vite config and proven in a real browser). The rendered proof — the Answers tab painted, an
 * Acknowledge click, the card gone afterwards — is a playwright run against
 * `dist/web/preview.html`.
 */

const root = resolve(import.meta.dirname, '../..');
const read = (rel: string): string => readFileSync(resolve(root, rel), 'utf8');

describe('the user’s answered questions are on the Questions tab, newest answer first', () => {
  it('is projected onto the snapshot by the host', () => {
    const guide = read('src/extension/guide.ts');
    expect(guide).toContain('answeredQuestions: board.answeredByUser.map(');
    expect(read('src/extension/index.ts')).toContain('...(answeredQuestions ? { answeredQuestions } : {})');
    expect(read('src/shared/protocol.ts')).toContain('export interface BoardAnsweredQuestion');
    // Optional on the wire: absent = not read, so the empty board carries none.
    expect(EMPTY_BOARD).not.toHaveProperty('answeredQuestions');
  });

  it('has no acknowledge intent left in the component, the protocol or the host', () => {
    expect(read('src/webview/components/QuestionsTab.vue')).not.toContain('acknowledgeQuestion');
    expect(read('src/shared/protocol.ts')).not.toContain("type: 'acknowledgeQuestion'");
    expect(read('src/extension/index.ts')).not.toContain("case 'acknowledgeQuestion':");
    expect(read('src/webview/optimistic.ts')).not.toContain('acknowledgeQuestion');
    expect(read('src/webview/in-flight.ts')).not.toContain('acknowledgeQuestion');
  });

  it('paints the open queue first, then the answered list in the tab’s own order', () => {
    const tab = read('src/webview/components/QuestionsTab.vue');
    expect(tab).toContain('<QuestionCard');
    expect(tab).toContain('Answered questions');
    expect(tab).toContain('answeredNewestFirst(props.snapshot.answeredQuestions');
    expect(tab.indexOf('<QuestionCard')).toBeLessThan(tab.indexOf('Answered questions\n'));
  });

  it('orders answered cards by answeredAt descending', () => {
    const cards = [
      { id: 'qold', answeredAt: '2026-09-15T17:02:00.000Z' },
      { id: 'qnone' },
      { id: 'qnew', answeredAt: '2026-10-05T07:26:17.660Z' },
      { id: 'qmid', answeredAt: '2026-09-16T14:30:00.000Z' },
    ];
    expect(answeredNewestFirst(cards).map(q => q.id)).toEqual(['qnew', 'qmid', 'qold', 'qnone']);
    // A copy: the snapshot the tab was given is not reordered under it.
    expect(cards[0].id).toBe('qold');
  });

  it('paints one page of answered cards, and Newer/Older turn it (user: _"… paginated"_)', () => {
    const tab = read('src/webview/components/QuestionsTab.vue');
    expect(tab).toContain('pageOf(answered.value, answeredAt.value)');
    expect(tab).toContain('v-for="q in answeredView.items"');
    expect(tab).not.toContain('v-for="q in answered"');
    expect(tab).toContain('@click="turnPage(-1)"');
    expect(tab).toContain('@click="turnPage(1)"');

    const list = Array.from({ length: ANSWERED_PAGE_SIZE * 2 + 3 }, (_, i) => i);
    const first = pageOf(list, 0);
    expect(first).toEqual({ items: list.slice(0, ANSWERED_PAGE_SIZE), page: 0, pages: 3 });
    // Older = next page, Newer = previous.
    const next = pageOf(list, first.page + 1);
    expect(next.items).toEqual(list.slice(ANSWERED_PAGE_SIZE, ANSWERED_PAGE_SIZE * 2));
    expect(pageOf(list, next.page - 1).items).toEqual(first.items);
    // Clamped: past the end lands on the last page, before the start on the first.
    expect(pageOf(list, 9)).toEqual({ items: list.slice(ANSWERED_PAGE_SIZE * 2), page: 2, pages: 3 });
    expect(pageOf(list, -1).page).toBe(0);
    expect(pageOf([], 0)).toEqual({ items: [], page: 0, pages: 1 });
  });

  it('folds every question the user answered, newest first, and nothing else', () => {
    const at = (iso: string) => new DateTime(new Date(iso));
    const task = (id: string, questions: TaskRecord['questions']) =>
      ({ id: new RecordId('task', id), questions }) as unknown as TaskRecord;
    const rows = [
      task('a', [
        { id: 'qold', ask: 'old', answer: 'yes', answered_at: at('2026-09-01T00:00:00Z') },
        { id: 'qopen', ask: 'still open' },
      ]),
      task('b', [
        { id: 'qnew', ask: 'new', answer: 'no', answered_at: at('2026-10-01T00:00:00Z') },
        { id: 'qsettled', ask: 'settled', settled: 'evidence says so' },
      ]),
    ] as TaskRecord[];
    expect(foldAnsweredByUser(rows).map(r => r.question.id)).toEqual(['qnew', 'qold']);
  });
});

describe('Claude’s answers to the user have a tab of their own', () => {
  it('is wired into the strip, in the reading order questions → answers', () => {
    const names = NAV_TABS.map(t => t.name);
    expect(names).toContain('answers');
    expect(names.indexOf('answers')).toBe(names.indexOf('questions') + 1);
    expect(NAV_TABS.find(t => t.name === 'answers')?.badgeTitle).toBeTruthy();
  });

  it('counts the notes waiting, and hides the badge rather than painting a zero', () => {
    expect(tabBadge('answers', EMPTY_BOARD)).toEqual({ show: false, count: 0, tone: 'prompt' });
    expect(
      tabBadge('answers', { ...EMPTY_BOARD, notes: [{ id: 'n1', ask: 'why?', answer: 'because' }] }),
    ).toEqual({ show: true, count: 1, tone: 'prompt' });
  });

  it('names both directions on the card, so neither can be read as the other', () => {
    const card = read('src/webview/components/NoteCard.vue');
    expect(card).toContain('You asked');
    expect(card).toContain('Claude answered');
    expect(read('src/webview/components/AnswersTab.vue')).toContain("type: 'acknowledgeNote'");
  });

  /**
   * ASKING SOMETHING BACK — user, 2026-09-22 (msg:u0x00pgrrjj6g1wvtl6j): _"Harness 'Answers for
   * you' has responses from LLM, but there's no way for me to ask followup questions (or trigger a
   * task from there, if LLM sees my response leads to it)"_.
   *
   * Pinned on THIS surface and not on `QuestionsTab.vue`: the 2026-09-22 move above left that tab
   * holding open questions only, so a follow-up control added there would be on a screen that
   * paints no notes at all.
   */
  it('lets the reader ask a follow-up from the note itself, without leaving the tab', () => {
    const card = read('src/webview/components/NoteCard.vue');
    // The box, and the button that sends it.
    expect(card).toContain('<textarea');
    expect(card).toMatch(/followUp: \[\{ noteId: string/);
    expect(card).toContain("send('followUp')");
    // The tab is what sends, through `sendTyped` — a refusal puts the words back in the box rather
    // than losing a paragraph the reader just wrote.
    const tab = read('src/webview/components/AnswersTab.vue');
    expect(tab).toContain("type: 'followUpNote'");
    expect(tab).toContain('sendTyped');
    expect(tab).toContain('@follow-up="onFollowUp"');
  });

  /**
   * AND MAKING WORK OUT OF IT — the second half of the same sentence: _"(or trigger a task from
   * there, if LLM sees my response leads to it)"_. Without a control here the reader who saw an
   * answer that implied work had to leave the tab and retype it into the capture box, which is the
   * retyping the follow-up box was added to remove.
   */
  it('lets the reader file work from the note itself, grounded in its ask and answer', () => {
    const card = read('src/webview/components/NoteCard.vue');
    expect(card).toMatch(/makeTask: \[\{ noteId: string/);
    expect(card).toContain("send('makeTask')");
    const tab = read('src/webview/components/AnswersTab.vue');
    expect(tab).toContain("type: 'createTaskFromNote'");
    expect(tab).toContain('@make-task="onMakeTask"');
    // The grounding is the host's, off the tracker's own copy of the note — not the board's.
    expect(read('src/extension/capture-intent.ts')).toContain('export function taskFromNoteWords');
    expect(read('src/extension/index.ts')).toContain("case 'createTaskFromNote':");
  });

  it('does not acknowledge the note as a side effect of asking about it', () => {
    // Asking something back is not being done with the answer: the row stays on the board until
    // the reader says so, and one control must never fire the other's intent.
    const card = read('src/webview/components/NoteCard.vue');
    expect(card).not.toContain("emit('acknowledge', note.id); emit(what");
    const tab = read('src/webview/components/AnswersTab.vue');
    expect(tab).not.toMatch(/onFollowUp[\s\S]{0,400}acknowledgeNote/);
    // Nor of filing work from it: the answer is still there to read after the task is queued.
    expect(tab).not.toMatch(/onMakeTask[\s\S]{0,400}acknowledgeNote/);
  });

  it('paints neither note control on the Questions tab, which holds no notes', () => {
    const tab = read('src/webview/components/QuestionsTab.vue');
    expect(tab).not.toContain('followUpNote');
    expect(tab).not.toContain('createTaskFromNote');
  });

  it('carries a note in the preview fixture, so the browser run has one to show', () => {
    const fixture = read('src/webview/preview/snapshot.js');
    expect(fixture).toContain('notes: noroot');
    expect(fixture).toContain('answeredAt:');
    expect(fixture).toContain('answeredQuestions: noroot');
  });
});

describe('the per-task view keeps what the board stopped showing', () => {
  const card = read('src/webview/components/TaskRow.vue');

  it('still shows the user’s own answer to every question on the task', () => {
    expect(card).toContain("{ questionState(q) === 'retracted' ? 'Your answer — retracted' : 'Your answer' }");
    expect(card).toContain('Settled on evidence — not your words');
  });

  it('lets an OPEN question be answered from the task itself, through the same intent', () => {
    expect(card).toContain("type: 'parkAnswer'");
    // Only while it is open: the tracker refuses a second answer, so an editable box beside a
    // recorded one would be a control that can only fail.
    expect(card).toMatch(/v-if="questionState\(q\) === 'open'"[\s\S]{0,400}ui\.answerBox\(\)/);
  });
});

describe('the tracker’s own question lifecycle is untouched', () => {
  it('still acknowledges, and still lists what is unacknowledged', () => {
    const tasks = read('src/tracker/db/tasks.ts');
    expect(tasks).toContain('export async function acknowledgeQuestion');
    expect(tasks).toContain('export async function listAnsweredUnacknowledgedQuestions');
    expect(read('src/tracker/db/board-read.ts')).toContain('foldAnsweredUnacknowledged');
    // The `question` step page keeps the verb the agent and the terminal address it by.
    expect(read('src/tracker/step.ts')).toContain('acknowledgeQuestion');
  });
});
