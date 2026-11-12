import type { Surreal } from 'surrealdb';
import { beforeEach, expect, test, vi } from 'vitest';
import { ArgvKind } from './argv.ts';
import { createMemDb } from './db/engine.ts';
import { renameTag } from './db/tags.ts';
import { insertTask } from './db/tasks.ts';
import { runStep } from './step.ts';

/**
 * `rename-tag` (`yeyauz00l3jowc086zjp`): rows link tags by id, so a rename writes the `tag` row
 * alone; onto an existing name it merges; scope tags are refused; tasks carrying it re-embed.
 */

let db: Surreal;

async function step(payload: Record<string, unknown>): Promise<{ code: number; out: string }> {
  const lines: string[] = [];
  const log = vi.spyOn(console, 'log').mockImplementation((...args: unknown[]) => {
    lines.push(args.map(a => String(a)).join(' '));
  });
  const code = await runStep(db, JSON.stringify(payload), ArgvKind.requests);
  log.mockRestore();
  return { code, out: lines.join('\n') };
}

const zero = new Array<number>(384).fill(0);
const recordingEmbed = (texts: string[]) => async (text: string) => {
  texts.push(text);
  return zero;
};

/** One task, context, topic and skill row carrying `tag`, plus `tag`'s description. */
async function seed(tag: string, description: string): Promise<void> {
  await db.query('UPSERT tag SET name = $tag, description = $description WHERE name = $tag', { tag, description });
  await insertTask(db, { title: `Work on ${tag}`, summary: `${tag} work`, tags: [tag] }, { embedding: zero });
  await db.query(
    `CREATE context SET text = $text, embedding = $zero, tags = fn::tag_refs([$tag]);
     CREATE topic SET text = $text, rule = 'Follow it.', tags = fn::tag_refs([$tag]);
     CREATE type::record('skill', $tag) SET hash = 'h', description = $text, tags = fn::tag_refs([$tag]);`,
    { tag, text: `about ${tag}`, zero },
  );
}

const tagsOf = async (table: string) => {
  const [rows] = await db.query<[string[][]]>(`SELECT VALUE tags FROM ${table}`);
  return rows;
};

beforeEach(async () => {
  ({ db } = await createMemDb());
});

test('a rename writes only the tag row: every row keeps its link and reads the new name', async () => {
  await seed('charts', 'drawing charts');
  const [before] = await db.query<[unknown[]]>('SELECT * FROM task, context, topic, skill ORDER BY id');
  const texts: string[] = [];

  expect(await renameTag(db, 'charts', 'dataviz', recordingEmbed(texts))).toEqual({ merged: false, reembedded: 1 });

  for (const table of ['task', 'context', 'topic', 'skill']) expect(await tagsOf(table)).toEqual([['dataviz']]);
  const [names] = await db.query<[{ name: string; description: string }[]]>(
    "SELECT name, description FROM tag WHERE name IN ['charts', 'dataviz']",
  );
  expect(names).toEqual([{ name: 'dataviz', description: 'drawing charts' }]);
  // Only the embedding moved: every other field of every row is as it was.
  const [after] = await db.query<[Record<string, unknown>[]]>('SELECT * FROM task, context, topic, skill ORDER BY id');
  const stripped = (rows: unknown[]) =>
    (rows as Record<string, unknown>[]).map(({ embedding: _e, tags: _t, ...rest }) => rest);
  expect(stripped(after)).toEqual(stripped(before));
  expect(texts).toEqual(['Work on charts | charts work | dataviz']);
});

test('renaming onto an existing tag repoints every row to the survivor and deletes the loser', async () => {
  await seed('charts', 'drawing charts');
  await seed('dataviz', 'charts and dashboards');
  await db.query("UPDATE tag SET aliases = ['plots'] WHERE name = 'charts'");
  const [[winner]] = await db.query<[string[]]>("SELECT VALUE record::id(id) FROM tag WHERE name = 'dataviz'");
  const texts: string[] = [];

  expect(await renameTag(db, 'charts', 'dataviz', recordingEmbed(texts))).toEqual({ merged: true, reembedded: 2 });

  for (const table of ['task', 'context', 'topic']) expect(await tagsOf(table)).toEqual([['dataviz'], ['dataviz']]);
  expect(await tagsOf('skill')).toEqual([['dataviz'], ['dataviz']]);
  const [rows] = await db.query<[{ id: string; name: string; description: string; aliases: string[] }[]]>(
    "SELECT record::id(id) AS id, name, description, aliases FROM tag WHERE name IN ['charts', 'dataviz']",
  );
  expect(rows).toEqual([{ id: winner, name: 'dataviz', description: 'charts and dashboards', aliases: ['plots'] }]);
  expect(texts.sort()).toEqual(['Work on charts | charts work | dataviz', 'Work on dataviz | dataviz work | dataviz']);
});

test('a task carrying both tags keeps the survivor once', async () => {
  await seed('charts', 'drawing charts');
  await seed('dataviz', 'charts and dashboards');
  await insertTask(db, { title: 'Both', summary: 'both', tags: ['charts', 'dataviz'] }, { embedding: zero });

  await renameTag(db, 'charts', 'dataviz', recordingEmbed([]));

  const [rows] = await db.query<[string[][]]>("SELECT VALUE tags FROM task WHERE title = 'Both'");
  expect(rows).toEqual([['dataviz']]);
});

test.each([
  ['lane/task', 'tasks'],
  ['moment/start', 'begin'],
  ['all-work', 'everything'],
  ['charts', 'lane/task'],
  ['charts', 'moment/end'],
  ['charts', 'all-work'],
])('a scope tag on either side is refused: %s → %s', async (from, to) => {
  await seed('charts', 'drawing charts');

  const res = await step({ page: 'rename-tag', from, to });

  expect(res.code).not.toBe(0);
  expect(res.out).toContain('is a scope tag');
  expect(await tagsOf('task')).toEqual([['charts']]);
});

test('the page renames, merges, and refuses an unknown tag', async () => {
  await seed('charts', 'drawing charts');
  await seed('dataviz', 'charts and dashboards');

  const renamed = await step({ page: 'rename-tag', from: 'charts', to: 'plots' });
  expect(renamed.code).toBe(0);
  expect(renamed.out).toMatch(/✓ renamed "charts" to "plots"; 1 task\(s\) re-embedded\./);

  const merged = await step({ page: 'rename-tag', from: 'plots', to: 'dataviz' });
  expect(merged.code).toBe(0);
  expect(merged.out).toMatch(/✓ merged "plots" into "dataviz"; 2 task\(s\) re-embedded\./);

  const unknown = await step({ page: 'rename-tag', from: 'plots', to: 'charts' });
  expect(unknown.code).not.toBe(0);
  expect(unknown.out).toContain('no tag "plots".');
});
