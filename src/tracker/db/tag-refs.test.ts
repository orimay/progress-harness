import type { RecordId, Surreal } from 'surrealdb';
import { beforeEach, expect, test } from 'vitest';
import { insertContext, listContexts } from './context.ts';
import { createMemDb } from './engine.ts';
import { applySchema } from './schema.ts';
import { getTask, insertTask } from './tasks.ts';
import { aliasesOf } from './tags.ts';
import { addTopicEntry, listAllTopicEntries, listTopicEntries } from './topics.ts';

/**
 * TAGS ARE REFERENCED BY ID: task, context, topic and skill rows hold `record<tag>` links, so a
 * tag's name lives on its `tag` row alone. Renaming that row renames the tag everywhere, and no
 * row that carries it is written.
 */

const ZERO_EMBEDDING = new Array<number>(384).fill(0);
const TABLES = ['task', 'context', 'topic', 'skill'] as const;

let db: Surreal;

beforeEach(async () => {
  ({ db } = await createMemDb());
});

/** Per row of `table`: whether every tag it holds is a record link, not a name. */
async function allLinks(table: string): Promise<boolean[]> {
  const [rows] = await db.query<[boolean[]]>(
    `SELECT VALUE array::all(tags ?? [], |$t| type::is_record($t)) FROM type::table($table)`,
    { table },
  );
  return rows;
}

/** Each row's tag ids as text and its `updated_at`, read without resolving names. */
async function rawRows(table: string): Promise<{ ids: string[]; updated: string }[]> {
  const [rows] = await db.query<[{ ids: string[]; updated: string }[]]>(
    `SELECT tags.map(|$t| <string> $t) AS ids, <string> updated_at AS updated FROM type::table($table)`,
    { table },
  );
  return rows;
}

test('a store holding tag names converts every row to tag links, creating the rows it lacks', async () => {
  const task = await insertTask(db, { title: 'Restyle', summary: 's', tags: ['ui', 'lane/task'] }, { embedding: ZERO_EMBEDDING });
  await insertContext(db, { text: 'Panel uses tokens', tags: ['ui'] }, { embedding: ZERO_EMBEDDING });
  await addTopicEntry(db, { tags: ['ui'], text: 'Touch targets are 44px\nEvery control.' });
  await db.query("CREATE skill:chart SET hash = 'h', description = 'draw charts', tags = fn::tag_refs(['ui'])");
  // The build before this one: `tags` held names, and `fresh` has no `tag` row.
  await db.query(`
    DEFINE FIELD OVERWRITE tags ON task TYPE array<string> DEFAULT [];
    DEFINE FIELD OVERWRITE tags ON context TYPE array<string> DEFAULT [];
    DEFINE FIELD OVERWRITE tags ON topic TYPE array<string>;
    DEFINE FIELD OVERWRITE tags ON skill TYPE option<array<string>>;
    UPDATE task SET tags = array::append(tags.name, 'fresh');
    UPDATE context SET tags = tags.name;
    UPDATE topic SET tags = tags.name;
    UPDATE skill SET tags = tags.name;
  `);
  for (const table of TABLES) expect(await allLinks(table)).toEqual([false]);
  const [taskBefore] = await rawRows('task');

  await db.query('DELETE schema_version:current');
  await applySchema(db);

  for (const table of TABLES) {
    expect(await allLinks(table)).toEqual([true]);
    const [info] = await db.query<[{ fields: Record<string, string> }]>(`INFO FOR TABLE ${table}`);
    expect(info.fields.tags).toContain('array<record<tag>>');
  }
  expect((await getTask(db, task.id as RecordId<'task'>))?.tags).toEqual(['ui', 'lane/task', 'fresh']);
  expect((await listContexts(db)).map(c => c.tags)).toEqual([['ui']]);
  expect((await listAllTopicEntries(db)).map(e => e.tags)).toEqual([['ui']]);
  const [skillTags] = await db.query<[string[][]]>('SELECT VALUE tags FROM skill');
  expect(skillTags).toEqual([['ui']]);
  const [fresh] = await db.query<[string[]]>("SELECT VALUE name FROM tag WHERE name = 'fresh'");
  expect(fresh).toEqual(['fresh']);
  // A format change is not an edit.
  expect((await rawRows('task'))[0]?.updated).toBe(taskBefore?.updated);
});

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

test('a moment tag split into its words folds back, and survives a later schema change', async () => {
  const split = await addTopicEntry(db, { tags: ['moment', 'start'], text: 'Commit leftover work before starting' });
  await addTopicEntry(db, { tags: ['moment', 'end', 'test'], text: 'Commit all work before completing' });
  await addTopicEntry(db, { tags: ['start'], text: 'A subject named start' });
  const task = await insertTask(db, { title: 'T', summary: 's', tags: ['moment/end', 'mobile-app/ui'] }, { embedding: ZERO_EMBEDDING });

  await db.query('DELETE schema_version:current');
  await applySchema(db);

  const tags = Object.fromEntries((await listAllTopicEntries(db)).map(e => [e.text, e.tags]));
  expect(tags).toEqual({
    'Commit leftover work before starting': ['moment/start'],
    'Commit all work before completing': ['moment/end', 'test'],
    'A subject named start': ['start'],
  });
  expect((await listTopicEntries(db, 'moment/start')).map(e => e.id)).toEqual([split.entry.id]);
  expect((await getTask(db, task.id as RecordId<'task'>))?.tags).toEqual(['moment/end', 'mobile-app', 'ui']);
});

test('the moment fold strips the word tags from tasks once and deletes their rows, keeping other tags', async () => {
  await addTopicEntry(db, { tags: ['moment', 'start'], text: 'Commit leftover work before starting' });
  await addTopicEntry(db, { tags: ['moment', 'end'], text: 'Commit all work before completing' });
  const task = await insertTask(db, { title: 'T', summary: 's', tags: ['start', 'end', 'ui'] }, { embedding: ZERO_EMBEDDING });
  await db.query(`UPSERT tag SET name = 'vcs', aliases = ['fossil'] WHERE name = 'vcs'`);
  const [before] = await rawRows('task');

  await db.query('DELETE schema_version:current; DELETE migration:moment_word_tags');
  await applySchema(db);

  expect(await aliasesOf(db, 'moment')).toBeUndefined();
  expect(await aliasesOf(db, 'start')).toBeUndefined();
  expect(await aliasesOf(db, 'end')).toBeUndefined();
  expect(await aliasesOf(db, 'vcs')).toEqual(['fossil']);
  expect((await getTask(db, task.id as RecordId<'task'>))?.tags).toEqual(['ui']);
  expect((await rawRows('task'))[0]?.updated).toBe(before?.updated);
  expect((await listTopicEntries(db, 'moment/end')).map(e => e.text)).toEqual(['Commit all work before completing']);

  // Once run, a task naming 'start' later keeps it, and its row stays.
  await insertTask(db, { title: 'U', summary: 's', tags: ['start'] }, { embedding: ZERO_EMBEDDING });
  await db.query('DELETE schema_version:current');
  await applySchema(db);
  expect(await aliasesOf(db, 'start')).toEqual([]);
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
