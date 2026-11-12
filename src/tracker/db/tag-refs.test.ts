import type { RecordId, Surreal } from 'surrealdb';
import { beforeEach, expect, test } from 'vitest';
import { insertContext, listContexts } from './context.ts';
import { createMemDb } from './engine.ts';
import { getTask, insertTask } from './tasks.ts';
import { addTopicEntry, listTopicEntries } from './topics.ts';

/**
 * TAGS ARE REFERENCED BY ID: task, context, topic and skill rows hold `record<tag>` links, so a
 * tag's name lives on its `tag` row alone. Renaming that row renames the tag everywhere, and no
 * row that carries it is written.
 */

const ZERO_EMBEDDING = new Array<number>(384).fill(0);

let db: Surreal;

beforeEach(async () => {
  ({ db } = await createMemDb());
});

/** Each row's tag ids as text and its `updated_at`, read without resolving names. */
async function rawRows(table: string): Promise<{ ids: string[]; updated: string }[]> {
  const [rows] = await db.query<[{ ids: string[]; updated: string }[]]>(
    `SELECT tags.map(|$t| <string> $t) AS ids, <string> updated_at AS updated FROM type::table($table)`,
    { table },
  );
  return rows;
}

test('renaming a tag row renames the tag on every task, context and topic, writing none of them', async () => {
  const task = await insertTask(db, { title: 'Restyle', summary: 's', tags: ['ui', 'lane/task'] }, { embedding: ZERO_EMBEDDING });
  await insertContext(db, { text: 'Panel uses tokens', tags: ['ui'] }, { embedding: ZERO_EMBEDDING });
  const rule = 'Touch targets are 44px\nEvery control.';
  await addTopicEntry(db, { tags: ['ui'], text: rule });
  const before = { task: await rawRows('task'), context: await rawRows('context'), topic: await rawRows('topic') };

  await db.query("UPDATE tag SET name = 'screens' WHERE name = 'ui'");

  expect((await getTask(db, task.id as RecordId<'task'>))?.tags).toEqual(['screens', 'lane/task']);
  expect((await listContexts(db)).map(c => c.tags)).toEqual([['screens']]);
  expect((await listTopicEntries(db, 'screens')).map(e => e.text)).toEqual([rule]);
  expect(await listTopicEntries(db, 'ui')).toEqual([]);
  expect({ task: await rawRows('task'), context: await rawRows('context'), topic: await rawRows('topic') }).toEqual(before);
});

test('a tag id finds its task, context and topic rows through `tags CONTAINS`, as a full scan does', async () => {
  await insertTask(db, { title: 'Restyle', summary: 's', tags: ['ui'] }, { embedding: ZERO_EMBEDDING });
  await insertContext(db, { text: 'Panel uses tokens', tags: ['ui'] }, { embedding: ZERO_EMBEDDING });
  await addTopicEntry(db, { tags: ['ui'], text: 'Touch targets are 44px\nEvery control.' });
  const [[ui]] = await db.query<[string[]]>("SELECT VALUE <string> id FROM tag WHERE name = 'ui'");

  for (const table of ['task', 'context', 'topic']) {
    // The literal id is what the engine plans an index read for; a param would hide the bug.
    const [indexed, scanned] = await db.query<[unknown[], unknown[]]>(
      `SELECT id FROM ${table} WHERE tags CONTAINS ${ui};
       SELECT id FROM ${table} WHERE array::any(tags, |$t| $t = ${ui});`,
    );
    expect(scanned).toHaveLength(1);
    expect(indexed).toEqual(scanned);
  }
});
