import { expect, test } from 'vitest';
import { createMemDb } from './engine.ts';
import { storeSkillTags } from './skills.ts';
import { describeTags, listTagDescriptions } from './tags.ts';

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
