import { expect, test, vi } from 'vitest';
import { createMemDb } from './engine.ts';
import { applySchema } from './schema.ts';
import { listTopicEntries, listTopicEntriesForTags } from './topics.ts';

type TableInfo = { fields: Record<string, string>; events: Record<string, string> };

/** How many `db.query` calls during `run` carried the DDL batch. */
async function countDdlBatches(db: Awaited<ReturnType<typeof createMemDb>>['db'], run: () => Promise<void>) {
  const spy = vi.spyOn(db, 'query');
  await run();
  const batches = spy.mock.calls.filter(([sql]) => String(sql).includes('DEFINE TABLE IF NOT EXISTS task SCHEMAFULL'));
  spy.mockRestore();
  return batches.length;
}

// A store defined by an older build carries a different DDL hash (or none): the DDL must run again
// and repair its drifted definitions.
test('re-applying the schema to a store from an older build repairs a drifted state ASSERT and a missing event', async () => {
  const { db } = await createMemDb();
  await db.query(`
    DEFINE FIELD OVERWRITE state ON task TYPE string ASSERT $value IN ['open','question'];
    REMOVE EVENT task_questions_state ON task;
    UPSERT schema_version:current SET hash = 'older-build';
  `);

  await applySchema(db);

  const [info] = await db.query<[TableInfo]>('INFO FOR TABLE task');
  expect(info.fields.state).not.toContain("'question'");
  expect(info.fields.state).toContain("'validating'");
  expect(Object.keys(info.events)).toContain('task_questions_state');
});

test('connecting twice runs the DDL batch on the first connect and none of it on the second', async () => {
  const { db } = await createMemDb();
  await db.query('DELETE schema_version');

  expect(await countDdlBatches(db, () => applySchema(db))).toBe(1);
  expect(await countDdlBatches(db, () => applySchema(db))).toBe(0);
});

test('a store with no recorded schema version ends up fully defined and recorded', async () => {
  const { db } = await createMemDb();
  await db.query(`REMOVE TABLE task; REMOVE TABLE schema_version;`);

  await applySchema(db);

  const [info] = await db.query<[TableInfo]>('INFO FOR TABLE task');
  expect(info.fields.state).toContain("'validating'");
  expect(Object.keys(info.events)).toContain('task_questions_state');
  expect(await countDdlBatches(db, () => applySchema(db))).toBe(0);
});

test('a store from the single-tag build keeps every topic entry, each under a one-element tags list', async () => {
  const { db } = await createMemDb();
  await db.query(`
    REMOVE TABLE topic;
    DEFINE TABLE topic SCHEMAFULL;
    DEFINE FIELD tag        ON topic TYPE string ASSERT string::len($value) > 0;
    DEFINE FIELD text       ON topic TYPE string ASSERT string::len($value) > 0;
    DEFINE FIELD created_at ON topic TYPE datetime VALUE $before OR time::now();
    DEFINE FIELD updated_at ON topic TYPE datetime VALUE time::now();
    DEFINE INDEX topic_tag  ON topic FIELDS tag;
    CREATE topic:told SET tag = 'test', text = 'Tests are black-box only\\nNo internals.';
    UPSERT schema_version:current SET hash = 'older-build';
  `);

  await applySchema(db);

  const [rows] = await db.query<[{ tags: string[]; text: string; tag?: string }[]]>('SELECT * FROM topic');
  expect(rows).toEqual([expect.objectContaining({ tags: ['test'], text: 'Tests are black-box only\nNo internals.' })]);
  expect(rows[0]).not.toHaveProperty('tag');
  const [info] = await db.query<[TableInfo & { indexes: Record<string, string> }]>('INFO FOR TABLE topic');
  expect(Object.keys(info.fields)).not.toContain('tag');
  expect(Object.keys(info.indexes)).toEqual(['topic_tags']);
  // Read back through the tag index, the way every brief reads it.
  expect((await listTopicEntries(db, 'test')).map(e => e.text)).toEqual(['Tests are black-box only\nNo internals.']);
  expect(await listTopicEntriesForTags(db, ['test'])).toHaveLength(1);
});
