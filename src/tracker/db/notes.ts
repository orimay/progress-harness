import { RecordId, type Surreal } from 'surrealdb';
import { type ClaudeNoteRecord, newNoteId } from './schema.ts';

/**
 * Mechanism B write/read helpers (see `ClaudeNoteRecord` for the "why its own table" rationale).
 * A `claude_note` never has a `state` and never gates a task — it is purely something the USER
 * asked CLAUDE, parked here until Claude answers it (immediately or later) and until the
 * end-of-session report surfaces it exactly once.
 */

/** Insert a note. If `answer` is given up front, it is recorded as already answered — the
 * "address it right away" path the user asked for as the preferred option. Otherwise the note is
 * created pending, to be answered later via `answerNote`. */
export async function insertNote(
  db: Surreal,
  fields: { ask: string; answer?: string; task?: RecordId<'task'> },
): Promise<ClaudeNoteRecord> {
  const id = new RecordId('claude_note', newNoteId());
  const [rows] = await db.query<[ClaudeNoteRecord[]]>(
    'CREATE $id SET ask = $ask, answer = $answer, answered_at = $answered_at, task = $task',
    {
      id,
      ask: fields.ask,
      answer: fields.answer,
      answered_at: fields.answer !== undefined ? new Date() : undefined,
      task: fields.task,
    },
  );
  const created = rows?.[0];
  if (!created) throw new Error('insertNote: CREATE returned no row');
  return created;
}

/** Resolves a note's short id (`n` + 6 base36 chars, minted by `newNoteId`) to its full record. */
export async function findNoteById(db: Surreal, id: string): Promise<ClaudeNoteRecord | undefined> {
  const bare = id.replace(/^claude_note:⟨?|⟩$/g, '');
  const [rows] = await db.query<[ClaudeNoteRecord[]]>('SELECT * FROM $id', {
    id: new RecordId('claude_note', bare),
  });
  return rows?.[0];
}

/** Records Claude's answer on a previously-pending note (the "address it later" path). Throws if
 * the note is already answered — same "never silently overwrite a decision" rule as `answerTask` —
 * unless `replace` is set: the answer is Claude's own words, and a wrong one must be correctable.
 * A replaced answer clears `reported_at` and `acknowledged_at`, so the correction is back on the
 * user's board and in the next report. */
export async function answerNote(
  db: Surreal,
  id: RecordId<'claude_note'>,
  answer: string,
  opts: { replace?: boolean } = {},
): Promise<ClaudeNoteRecord> {
  const [selfRows] = await db.query<[ClaudeNoteRecord[]]>('SELECT * FROM $id', { id });
  const self = selfRows?.[0];
  if (!self) throw new Error(`answerNote: note ${id.toString()} not found`);
  if (self.answer !== undefined && opts.replace !== true) {
    throw new Error(`answerNote: note ${id.toString()} is already answered`);
  }
  const [rows] = await db.query<[ClaudeNoteRecord[]]>(
    'UPDATE $id SET answer = $answer, answered_at = $now, reported_at = NONE, acknowledged_at = NONE',
    { id, answer, now: new Date() },
  );
  const updated = rows?.[0];
  if (!updated) throw new Error(`answerNote: note ${id.toString()} update returned no row`);
  return updated;
}

/** Every note answered but not yet surfaced in an end-of-session report — the exact set `guide
 * report` (and the `note` step page's report surface) prints, then marks reported. */
export async function listUnreportedAnsweredNotes(db: Surreal): Promise<ClaudeNoteRecord[]> {
  const [rows] = await db.query<[ClaudeNoteRecord[]]>(
    'SELECT * FROM claude_note WHERE answer != NONE AND reported_at = NONE ORDER BY created_at, id',
  );
  return rows ?? [];
}

/** Every note still awaiting Claude's own answer — parked, not yet addressed. */
export async function listPendingNotes(db: Surreal): Promise<ClaudeNoteRecord[]> {
  const [rows] = await db.query<[ClaudeNoteRecord[]]>(
    'SELECT * FROM claude_note WHERE answer = NONE ORDER BY created_at, id',
  );
  return rows ?? [];
}

/** Marks a batch of notes reported — each note is reported AT MOST once. */
export async function markNotesReported(
  db: Surreal,
  ids: RecordId<'claude_note'>[],
): Promise<void> {
  const now = new Date();
  for (const id of ids) {
    await db.query('UPDATE $id SET reported_at = $now', { id, now });
  }
}

/**
 * The USER acknowledges an answered note: "I have read it, take it off my board." Refuses an
 * UNANSWERED note (there is nothing to have read yet) and refuses a second acknowledgement, the
 * same never-silently-overwrite rule `answerNote` and `answerTask` apply.
 *
 * Non-destructive by design — the row keeps its ask, answer and timestamps, and
 * `listAcknowledgedNotes` reads them back.
 */
export async function acknowledgeNote(
  db: Surreal,
  id: RecordId<'claude_note'>,
): Promise<ClaudeNoteRecord> {
  const [selfRows] = await db.query<[ClaudeNoteRecord[]]>('SELECT * FROM $id', { id });
  const self = selfRows?.[0];
  if (!self) throw new Error(`acknowledgeNote: note ${id.toString()} not found`);
  if (self.answer === undefined) {
    throw new Error(`acknowledgeNote: note ${id.toString()} has no answer yet`);
  }
  if (self.acknowledged_at !== undefined) {
    throw new Error(`acknowledgeNote: note ${id.toString()} is already acknowledged`);
  }
  const [rows] = await db.query<[ClaudeNoteRecord[]]>('UPDATE $id SET acknowledged_at = $now', {
    id,
    now: new Date(),
  });
  const updated = rows?.[0];
  if (!updated) throw new Error(`acknowledgeNote: note ${id.toString()} update returned no row`);
  return updated;
}

/**
 * Answered but NOT yet acknowledged — exactly what the Progress board shows the user, and
 * exactly what an acknowledgement removes from it. Independent of `reported_at`: a note Claude
 * already reported is still on the user's board until the USER acknowledges it.
 */
export const ANSWERED_UNACKNOWLEDGED_NOTES_QUERY =
  'SELECT * FROM claude_note WHERE answer != NONE AND acknowledged_at = NONE ORDER BY created_at, id';

export async function listAnsweredUnacknowledgedNotes(db: Surreal): Promise<ClaudeNoteRecord[]> {
  const [rows] = await db.query<[ClaudeNoteRecord[]]>(ANSWERED_UNACKNOWLEDGED_NOTES_QUERY);
  return rows ?? [];
}

/** Notes on `task` still on the user's board — pending, or answered and not acknowledged. */
export async function listOpenNotesForTask(
  db: Surreal,
  task: RecordId<'task'>,
): Promise<ClaudeNoteRecord[]> {
  const [rows] = await db.query<[ClaudeNoteRecord[]]>(
    'SELECT * FROM claude_note WHERE task = $task AND acknowledged_at = NONE ORDER BY created_at, id',
    { task },
  );
  return rows ?? [];
}

/** Everything the user has already acknowledged — off the board, still readable. */
export async function listAcknowledgedNotes(db: Surreal): Promise<ClaudeNoteRecord[]> {
  const [rows] = await db.query<[ClaudeNoteRecord[]]>(
    'SELECT * FROM claude_note WHERE acknowledged_at != NONE ORDER BY acknowledged_at, id',
  );
  return rows ?? [];
}
