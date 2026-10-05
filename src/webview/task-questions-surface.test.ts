import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  QUESTION_ANSWERED_TITLE,
  QUESTION_OPEN_TITLE,
  QUESTION_SETTLED_TITLE,
  questionHandleTitle,
  questionRetractedByTitle,
  questionRetractedTitle,
  questionSettledByTitle,
  TASK_QUESTIONS_TITLE,
} from './useBoard.ts';

/**
 * THE QUESTIONS A TASK TURNED ON ARE ON THE TASK CARD.
 *
 * USER REPORT, 2026-09-21: "task view doesn't show all the relevant things — context added,
 * attachments, message that caused it, questions and answers". This file is the last of those: a
 * question LIVES ON its task, but the board's only two question surfaces are QUEUES addressed to
 * the user — the open set across every task, and a capped feed of resolutions not yet acknowledged
 * — so a question the user answered and then acknowledged was readable nowhere but a terminal.
 *
 * The Vue component is not mounted here (see vitest.config.ts: the webview is proven in a real
 * browser against `dist/web/preview.html`). What this pins is the seam a browser run cannot fail
 * on later without somebody noticing — the projection, and the fact that the card keeps the four
 * states apart the way the tracker does.
 */

const root = resolve(import.meta.dirname, '../..');
const read = (rel: string): string => readFileSync(resolve(root, rel), 'utf8');

/** A tooltip has to be a sentence that explains, not a restatement of the label. */
const explains = (label: string, title: string) => {
  expect(title.trim().length, `"${label}" has an empty explanation`).toBeGreaterThan(24);
  expect(title.trim().toLowerCase()).not.toBe(label.trim().toLowerCase());
};

describe('the host projects a task’s own questions onto the snapshot', () => {
  const guide = read('src/extension/guide.ts');

  it('reads them off the task row it already has', () => {
    expect(guide).toContain('questions: questionsOf(t),');
    expect(guide).toContain('const questions = task.questions ?? [];');
    // Absent, never `[]`: no card may paint a "Questions (0)" heading on a task nobody has asked
    // anything about — the same rule `notesOf` states.
    expect(guide).toContain('if (questions.length === 0) return undefined;');
  });

  it('carries the WHOLE history, not the queues the other two lists are', () => {
    const projection = guide.slice(
      guide.indexOf('function questionsOf'),
      guide.indexOf('function sortTasks'),
    );
    expect(projection).not.toContain('isUnresolved');
    expect(projection).not.toContain('acknowledged');
    expect(projection).not.toContain('filter');
  });

  it('keeps the user’s answer, a worker’s settlement and a retraction as separate fields', () => {
    // Never merged into one "resolution" string: a settlement is a worker's reasoning on recorded
    // evidence and must not render as something the user said, and a retracted answer must not
    // render as one that stands.
    const protocol = read('src/shared/protocol.ts');
    expect(protocol).toContain('export interface BoardTaskQuestion');
    expect(protocol).toMatch(/questions\?: BoardTaskQuestion\[\];/);
    for (const field of [
      'answer?: string;',
      'settled?: string;',
      'settledBy?: string;',
      'answerRetractedTo?: string;',
      'answerRetractedBy?: string;',
    ]) {
      expect(protocol).toContain(field);
    }
  });
});

describe('the task card paints them', () => {
  const row = read('src/webview/components/TaskRow.vue');
  /** The formatter is free to break a long interpolation across lines — `{{ expr\n}}` — and the
   *  newline lands INSIDE the expression, so nothing about what renders changes. A source-shape
   *  check that reads the raw text fails on a reflow and says nothing about the card, so the checks
   *  below read a whitespace-collapsed copy. */
  const flat = row.replace(/\s+/g, ' ');

  it('gives the questions their own counted section, and says how many are holding the task', () => {
    expect(row).toContain('v-if="props.task.questions?.length"');
    expect(flat).toContain(':label="questionsLabel"');
    const fn = /const questionsLabel = computed\([\s\S]*?\n  \}\);/.exec(row)?.[0] ?? '';
    expect(fn).toContain('Questions (${total}, ${openQuestions.value} waiting on you)');
    expect(fn).toContain('Questions (${total})');
  });

  it('decides the state in the tracker’s own order of precedence', () => {
    // Settled before retracted before answered before open — character for character the order
    // `questionsBlock` uses in tracker/display.ts. Read them in any other order and a settled
    // question that was also answered would paint as the user's words.
    expect(row).toContain(
      "q.settled ? 'settled' : q.answerRetractedTo ? 'retracted' : q.answer ? 'answered' : 'open'",
    );
  });

  it('renders the ask, and the done-when only while the question is still open', () => {
    expect(row).toContain('renderMarkdown(q.ask)');
    expect(row).toContain("questionState(q) === 'open' && q.verify");
  });

  it('labels the user’s answer as theirs', () => {
    expect(row).toContain('renderMarkdown(q.answer)');
    expect(row).toContain('Your answer');
  });

  it('says in WORDS that a settlement is not the user’s words, and names what determined it', () => {
    expect(row).toContain('Settled on evidence — not your words');
    expect(row).toContain('renderMarkdown(q.settled)');
    expect(row).toContain("Determined by: {{ q.settledBy || '(unrecorded)' }}");
  });

  it('labels "Your answer" right beside the settled-on-evidence note', () => {
    const pair = /<div :class="ui\.settledPair\(\)">[\s\S]*?\n {16}<\/div>/.exec(row)?.[0] ?? '';
    expect(pair).toContain('Settled on evidence — not your words');
    expect(pair).toMatch(/Settled on evidence — not your words[\s\S]*Your answer/);
    expect(pair).toContain('renderMarkdown(q.answer)');
    expect(pair).toContain("'None given'");
  });

  it('marks a RETRACTED answer as one not to act on, and names what stands instead', () => {
    expect(row).toContain('Your answer — retracted');
    expect(row).toContain('Replaced by: {{ q.answerRetractedTo }}');
    expect(row).toContain('Retracted on: {{ q.answerRetractedBy }}');
    // Colour is never the only carrier: the pill says it, the label says it, the replacement is
    // named, and the strike-through only repeats what all three already said.
    expect(row).toContain("ui.prose({ retired: questionState(q) === 'retracted' })");
  });

  it('explains every label it paints', () => {
    explains('Questions', TASK_QUESTIONS_TITLE);
    explains('qm4t0rb', questionHandleTitle('qm4t0rb'));
    explains('waiting on you', QUESTION_OPEN_TITLE);
    explains('Your answer', QUESTION_ANSWERED_TITLE);
    explains('settled on evidence', QUESTION_SETTLED_TITLE);
    explains('Determined by', questionSettledByTitle('`notesOf` in src/extension/guide.ts'));
    explains('answer retracted', questionRetractedTitle('the note lives on the task card'));
    explains('Retracted on', questionRetractedByTitle('the user’s own later words'));
    // The two "there is text here that is not your current word" warnings must not read alike.
    expect(questionRetractedTitle('x')).not.toBe(QUESTION_SETTLED_TITLE);
  });
});

describe('the preview fixture', () => {
  const fixture = read('src/webview/preview/snapshot.js');

  it('carries one question of each shape, so the browser run has all four to show', () => {
    expect(fixture).toContain('questions: [');
    expect(fixture).toContain('answerRetractedTo:');
    expect(fixture).toContain('answerRetractedBy:');
    expect(fixture).toMatch(/settledBy: '`notesOf` in src\/extension\/guide\.ts'/);
  });

  it('puts the open one on the task whose state says it is parked', () => {
    // A `stateRaw: 'questions'` task with no open question on its card would teach the reader that
    // the pill and the section can disagree.
    const parked = fixture.slice(fixture.indexOf("id: 'av16v05lkh9s53os690h'"));
    expect(parked).toContain("stateRaw: 'questions'");
    expect(parked.slice(0, parked.indexOf('createdAt:'))).toContain("id: 'qm4t0rb'");
  });
});
