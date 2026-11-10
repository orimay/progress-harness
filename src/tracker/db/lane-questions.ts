import { RecordId, type Surreal } from 'surrealdb';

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

export async function addLaneQuestion(db: Surreal, q: { ask: string; tasks: string[] }): Promise<string> {
  const [rows] = await db.query<[Row[]]>('CREATE lane_question SET ask = $ask, tasks = $tasks', {
    ask: q.ask,
    tasks: q.tasks.map(t => new RecordId('task', t)),
  });
  return String(rows[0].id.id);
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
