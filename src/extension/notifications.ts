/**
 * WHICH BOARD EVENTS RAISE A VS CODE NOTIFICATION, kept out of `index.ts` so it can be tested
 * without `vscode`.
 *
 * USER, 2026-09-25 (msg:41ykinczs9iu1fy67xrf): _"We want to be able to specify notifications, if
 * all tasks are done, or if there are responses or if there are questions"_ — each one switched on
 * or off on its own (`progressHarness.notifications.*`, also on the Profiles tab).
 *
 * Every event is a CHANGE between two snapshots of the same root, never a state: a board that opens
 * on ten unanswered questions is not ten new questions, so the first snapshot of a root only sets
 * the baseline. A failed tracker read (`workable: null`) is not "nothing left" either.
 */
import {
  type BoardSnapshot,
  NotificationKind,
  type NotificationSettings,
} from '../shared/protocol.ts';

/** What one snapshot says about the three events — all the diff needs. */
export interface NotificationFacts {
  root: null | string;
  /**
   * Tasks a worker can still move: ready, being worked, or being checked. Blocked, question-parked
   * and user-parked (`feedback`) tasks are NOT counted — user, on this task: "when all the open
   * tasks are done (since some may be blocked or be under questions) … some may even be paused".
   * Null when the tracker was not read.
   */
  workable: null | number;
  questionIds: readonly string[];
  noteIds: readonly string[];
}

export interface Notice {
  kind: NotificationKind;
  text: string;
}

/** The part of a board read the facts come from — a full snapshot, or a background folder's read. */
export interface NotificationSource {
  root?: null | string;
  counts: Pick<BoardSnapshot['counts'], 'active' | 'open' | 'validating'>;
  questions: readonly { id: string }[];
  notes: readonly { id: string }[];
}

export function notificationFacts(snap: NotificationSource): NotificationFacts {
  const { open, active, validating } = snap.counts;
  return {
    root: snap.root ?? null,
    workable:
      open === null || active === null || validating === null ? null : open + active + validating,
    questionIds: snap.questions.map(q => q.id),
    noteIds: snap.notes.map(n => n.id),
  };
}

const plural = (n: number, word: string): string => `${n} ${word}${n === 1 ? '' : 's'}`;

/** The notices `next` earns over `prev`, filtered by the user's switches. */
export function noticesFor(
  prev: NotificationFacts | undefined,
  next: NotificationFacts,
  settings: NotificationSettings,
): Notice[] {
  if (!prev || prev.root !== next.root) return [];
  const notices: Notice[] = [];
  if (
    settings.allTasksDone &&
    prev.workable !== null &&
    prev.workable > 0 &&
    next.workable === 0
  ) {
    notices.push({
      kind: NotificationKind.allTasksDone,
      text: 'All open tasks are done — nothing is left to work, check or validate.',
    });
  }
  const newNotes = next.noteIds.filter(id => !prev.noteIds.includes(id)).length;
  if (settings.responses && newNotes > 0) {
    notices.push({
      kind: NotificationKind.responses,
      text: `${plural(newNotes, 'new answer')} for you on the Answers tab.`,
    });
  }
  const newQuestions = next.questionIds.filter(id => !prev.questionIds.includes(id)).length;
  if (settings.questions && newQuestions > 0) {
    notices.push({
      kind: NotificationKind.questions,
      text: `${plural(newQuestions, 'new question')} waiting for you on the Questions tab.`,
    });
  }
  return notices;
}

/**
 * A notice from a folder the board is NOT showing. USER, 2026-10-01 (msg:kakduen7zrkgk8pc7u4k):
 * _"instead of showing notification from another folder when i switch there, notify me when it
 * happens, just say it was in another folder and make notification open that"_.
 */
export function otherFolderNotice(
  notice: Notice,
  folder: string,
): { message: string; button: string } {
  return {
    message: `Progress, in another folder (${folder}): ${notice.text}`,
    button: `Open ${folder}`,
  };
}
