import { DateTime, RecordId, type Surreal } from 'surrealdb';
import { newQuestionId } from './schema.ts';
import { appendTaskQuestion } from './tasks.ts';

/** A user call out of the lanes (schema.ts "lane_question"), linked to 0..N tasks by id. */
export interface LaneQuestion {
  id: string;
  ask: string;
  tasks: string[];
  answer?: string;
}

interface Row {
  id: RecordId;
  ask: string;
  tasks: RecordId[];
  answer?: string;
}

const toQuestion = (r: Row): LaneQuestion => ({
  id: String(r.id.id),
  ask: r.ask,
  tasks: r.tasks.map(t => String(t.id)),
  ...(r.answer !== undefined ? { answer: r.answer } : {}),
});

/**
 * One question, linked to every involved task. Each linked task also carries it as an ordinary task
 * question under one shared id: shown and answered where every question is, it holds the task (and
 * its dependants) in `questions`, and one answer settles every copy (see `answerTask`).
 */
export async function addLaneQuestion(
  db: Surreal,
  q: { ask: string; tasks: string[] },
): Promise<string> {
  const qid = newQuestionId();
  const [rows] = await db.query<[Row[]]>(
    'CREATE lane_question SET ask = $ask, tasks = $tasks, qid = $qid',
    {
      ask: q.ask,
      tasks: q.tasks.map(t => new RecordId('task', t)),
      qid,
    },
  );
  const summary =
    q.tasks.length > 1 ? `lane question, shared by ${q.tasks.length} tasks` : 'lane question';
  for (const t of q.tasks)
    await appendTaskQuestion(db, new RecordId('task', t), {
      id: qid,
      ask: q.ask,
      asked_at: new DateTime(),
      summary,
    });
  return String(rows[0].id.id);
}

/** An answer to a lane question's task copy: every other copy and the lane row get it too. */
export async function settleLaneQuestion(
  db: Surreal,
  qid: string,
  answer: string,
  answered: RecordId<'task'>,
): Promise<void> {
  const [rows] = await db.query<[Row[]]>(
    'UPDATE lane_question SET answer = $answer, answered_at = time::now() WHERE qid = $qid AND answer = NONE',
    { qid, answer },
  );
  for (const t of rows.flatMap(r => r.tasks)) {
    if (String(t) === String(answered)) continue;
    const [own] = await db.query<[{ questions?: { id: string; answer?: string }[] }[]]>(
      'SELECT questions FROM $id',
      { id: t },
    );
    const qs = own?.[0]?.questions;
    if (!qs?.some(q => q.id === qid && q.answer === undefined)) continue;
    await db.query('UPDATE $id SET questions = $qs', {
      id: t,
      qs: qs.map(q =>
        q.id === qid && q.answer === undefined ? { ...q, answer, answered_at: new DateTime() } : q,
      ),
    });
  }
}

export async function listLaneQuestions(db: Surreal): Promise<LaneQuestion[]> {
  const [rows] = await db.query<[Row[]]>('SELECT * FROM lane_question ORDER BY created_at');
  return rows.map(toQuestion);
}

export async function answerLaneQuestion(db: Surreal, id: string, answer: string): Promise<void> {
  await db.query('UPDATE $id SET answer = $answer, answered_at = time::now()', {
    id: new RecordId('lane_question', id),
    answer,
  });
}

/** Ids of tasks linked to an unanswered question: their landing waits on the answer. */
export async function heldTaskIds(db: Surreal): Promise<string[]> {
  const [ids] = await db.query<[RecordId[]]>(
    'SELECT VALUE tasks FROM lane_question WHERE answer = NONE',
  );
  return [...new Set((ids as unknown as RecordId[][]).flat().map(t => String(t.id)))];
}
