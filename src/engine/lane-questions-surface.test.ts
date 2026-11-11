import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { createMemDb } from '../tracker/db/engine.ts';
import { addLaneQuestion, heldTaskIds } from '../tracker/db/lane-questions.ts';
import { answerTask, getTask, insertTask } from '../tracker/db/tasks.ts';
import { RECIPE_PATH } from './isolation-recipe.ts';
import { runLanes, WeaveLane } from './lane-pool.ts';
import { useTestTimeout } from './test-timeout.ts';

useTestTimeout();

/**
 * Spec rkmwkz7 (5): a lane question is shown and answerable where every task question is, holds
 * its linked tasks (so their dependants wait), one answer releases all of them, and the weave
 * lane's held state clears once a held task runs again.
 */
const ZERO = new Array<number>(384).fill(0);

describe('lane questions surface as task questions', () => {
  const linked = async () => {
    const { db } = await createMemDb();
    const tasks = await Promise.all(
      ['a', 'b', 'c'].map(t =>
        insertTask(db, { title: t, summary: t, verify: t }, { embedding: ZERO }),
      ),
    );
    const ids = tasks.map(t => String(t.id.id));
    await addLaneQuestion(db, { ask: 'whose f.txt wins?', tasks: ids });
    return { db, tasks, ids };
  };

  it('every linked task carries the question and waits in questions', async () => {
    const { db, tasks } = await linked();
    for (const t of tasks) {
      const row = await getTask(db, t.id);
      expect(row?.state).toBe('questions');
      expect(row?.questions?.map(q => q.ask)).toEqual(['whose f.txt wins?']);
    }
    const qids = new Set<string>();
    for (const t of tasks) qids.add((await getTask(db, t.id))!.questions![0].id);
    expect(qids.size).toBe(1);
  });

  it('answering it on one task answers it on all, and releases every hold', async () => {
    const { db, tasks } = await linked();
    const qid = (await getTask(db, tasks[0].id))!.questions![0].id;
    await answerTask(db, tasks[1].id, 'b wins', qid);
    for (const t of tasks) {
      const row = await getTask(db, t.id);
      expect(row?.questions?.[0].answer).toBe('b wins');
      expect(row?.state).not.toBe('questions');
    }
    expect(await heldTaskIds(db)).toEqual([]);
  });
});

describe('weave lane held state', () => {
  it('a held task that runs again is no longer held, and the question clears with its last task', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'lane-held-'));
    mkdirSync(join(dir, '.guide'), { recursive: true });
    writeFileSync(join(dir, RECIPE_PATH), 'not json');
    const lane = new WeaveLane();
    lane.held.push('a');
    lane.question = { ask: 'q?', tasks: ['a'] };
    await runLanes({
      projectDir: dir,
      wanted: 1,
      weaveLane: lane,
      tasks: [{ id: 'a', tags: [] }],
      spawn: async () => {},
    });
    expect(lane.held).toEqual([]);
    expect(lane.question).toBeUndefined();
  });
});
