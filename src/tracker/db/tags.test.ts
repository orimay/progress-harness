import { expect, test } from 'vitest';
import { createMemDb } from './engine.ts';
import { applySchema } from './schema.ts';
import { storeSkillTags } from './skills.ts';
import { describeTags, listTagDescriptions } from './tags.ts';

test('a store from the skill_tag build moves each meaning onto a tag row, adds a row per used name, and drops skill_tag', async () => {
  const { db } = await createMemDb();
  await db.query(`
    DEFINE TABLE skill_tag SCHEMAFULL;
    DEFINE FIELD meaning ON skill_tag TYPE string;
    CREATE skill_tag:\`make-chart\` SET meaning = 'draw chart or dashboard';
    DEFINE FIELD OVERWRITE tags ON topic TYPE array<string>;
    CREATE topic SET tags = ['ui', 'make-chart'], text = 'Charts follow the house style';
    UPSERT schema_version:current SET hash = 'older-build';
  `);

  await applySchema(db);

  const [rows] = await db.query<[{ name: string; description?: string }[]]>(
    'SELECT name, description FROM tag ORDER BY name',
  );
  // `test`, `ui`, `vcs`: the seeded alias rows (`tag-alias.test.ts`).
  expect(rows).toEqual([
    { name: 'make-chart', description: 'draw chart or dashboard' },
    { name: 'test' },
    { name: 'ui' },
    { name: 'vcs' },
  ]);
  const [info] = await db.query<[{ tables: Record<string, string> }]>('INFO FOR DB');
  expect(Object.keys(info.tables)).toContain('tag');
  expect(Object.keys(info.tables)).not.toContain('skill_tag');
});

test('a tag name is one row: describing it twice updates that row', async () => {
  const { db } = await createMemDb();
  await describeTags(db, { ui: 'screens and layout' });
  await describeTags(db, { ui: 'what the user sees' });

  const [rows] = await db.query<[{ name: string }[]]>("SELECT name FROM tag WHERE name = 'ui'");
  expect(rows).toEqual([{ name: 'ui' }]);
  expect(await listTagDescriptions(db)).toEqual({ ui: 'what the user sees' });
  await expect(db.query("CREATE tag SET name = 'ui'")).rejects.toThrow(/tag_name/);
});

test('skill meanings sent on the skills page land in the tag table', async () => {
  const { db } = await createMemDb();
  await storeSkillTags(db, {}, { 'make-chart': 'draw chart or dashboard' });

  expect(await listTagDescriptions(db)).toEqual({ 'make-chart': 'draw chart or dashboard' });
});
