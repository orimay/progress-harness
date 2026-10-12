import { RecordId, type Surreal } from 'surrealdb';
import { beforeEach, describe, expect, it } from 'vitest';
import { createMemDb } from './engine.ts';
import { applySchema, msOf, type TaskRecord, type TopicRecord } from './schema.ts';
import { insertTask } from './tasks.ts';
import { addTopicEntry, listTopicEntries, pickRuleTag, ruleTextProblem } from './topics.ts';

/**
 * FLAT GUIDANCE TAGS (user message up7ub4paip4c2bgs3akv): "no tags inside tags", `ui` must be
 * creatable beside a legacy `mobile-app/ui`, one instruction may carry several tags and
 * several instructions may share one.
 */

const ZERO_EMBEDDING = new Array<number>(384).fill(0);

let db: Surreal;

beforeEach(async () => {
  ({ db } = await createMemDb());
});

describe('a new tag is one flat subject', () => {
  it('refuses a slashed subject tag', () => {
    const picked = pickRuleTag('mobile-app/ui', [], {});
    expect(picked).toMatchObject({ refused: expect.stringContaining('no "/"') });
  });

  it('accepts `ui` while `mobile-app/ui` is in the index', () => {
    expect(pickRuleTag('ui', ['mobile-app/ui'], {})).toEqual({ tag: 'ui', reused: false });
  });

  it('refuses an alias of a tag, naming the tag to reuse', () => {
    const aliases = { ux: 'ui', jujutsu: 'vcs', tdd: 'test' };
    expect(pickRuleTag('tdd', ['test'], aliases)).toEqual({
      refused: '"tdd" is the same subject as the existing tag "test" — reuse it.',
      twin: 'test',
    });
    expect(pickRuleTag('ui', ['ux'], aliases)).toEqual({ tag: 'ui', reused: false });
    expect(pickRuleTag('jujutsu', [], aliases)).toMatchObject({ twin: 'vcs' });
    expect(pickRuleTag('testing', ['test'], aliases)).toEqual({ tag: 'testing', reused: false });
  });

  it('refuses a vague word or a kind of task as a new tag', () => {
    for (const tag of ['decision', 'workflow'])
      expect(pickRuleTag(tag, [], {})).toMatchObject({ refused: expect.stringContaining('names no subject') });
    for (const tag of ['bug', 'feature'])
      expect(pickRuleTag(tag, [], {})).toMatchObject({ refused: expect.stringContaining('"all-work"') });
  });

  it('still files under a lane tag, which code owns', () => {
    expect(pickRuleTag('lane/task', [], {})).toEqual({ tag: 'lane/task', reused: true });
  });
});

describe('legacy slashed tags migrate to flat ones', () => {
  it('splits `mobile-app/ui` into its parts on topics and tasks, keeping every rule and lane tag', async () => {
    const rule = 'Touch targets are 44px or larger\nEvery tappable control.';
    const task = await insertTask(
      db,
      { title: 'Restyle the panel', summary: 's', tags: ['mobile-app/ui', 'lane/task'] },
      { embedding: ZERO_EMBEDDING },
    );
    // That build stored tag names, not `tag` ids.
    await db.query(
      `DEFINE FIELD OVERWRITE tags ON task TYPE array<string> DEFAULT [];
       UPDATE task SET tags = tags.name;
       DEFINE FIELD OVERWRITE tags ON topic TYPE array<string>;
       CREATE $id SET tags = $tags, text = $text`,
      { id: new RecordId('topic', 'tlegacy'), tags: ['mobile-app/ui', 'lane/task', 'ui'], text: rule },
    );

    // A store defined by the build before this one: its recorded DDL hash differs.
    await db.query('DELETE schema_version:current');
    await applySchema(db);

    const [topics] = await db.query<[TopicRecord[]]>('SELECT * FROM topic');
    expect(topics).toHaveLength(1);
    expect(topics?.[0]?.text).toBe(rule);
    expect(topics?.[0]?.tags).toEqual(['mobile-app', 'ui', 'lane/task']);
    const [tasks] = await db.query<[TaskRecord[]]>('SELECT * FROM $id', { id: task.id });
    expect(tasks?.[0]?.tags).toEqual(['mobile-app', 'ui', 'lane/task']);
    expect((await listTopicEntries(db, 'ui')).map(e => e.text)).toEqual([rule]);
  });
});

describe('tags and instructions are many-to-many', () => {
  it('one instruction carries several tags, and several instructions share one tag', async () => {
    const touch = 'Touch targets are 44px or larger\nEvery tappable control.';
    const contrast = 'Text contrast is 4.5:1 or more\nBody text against its background.';
    await addTopicEntry(db, { tags: ['ui', 'a11y'], text: touch });
    await addTopicEntry(db, { tags: ['ui'], text: contrast });

    expect((await listTopicEntries(db, 'ui')).map(e => e.text)).toEqual([touch, contrast]);
    expect((await listTopicEntries(db, 'a11y')).map(e => e.text)).toEqual([touch]);
    const [entry] = await listTopicEntries(db, 'a11y');
    expect(entry?.tags).toEqual(['ui', 'a11y']);
  });
});

describe('entries read back in authoring order', () => {
  it('entries filed back to back, inside one millisecond, keep the order they were filed in', async () => {
    const texts = Array.from({ length: 20 }, (_, i) => `Rule ${i}\nFiled ${i}th.`);
    for (const text of texts) await addTopicEntry(db, { tags: ['ui'], text });

    const read = await listTopicEntries(db, 'ui');
    expect(read.map(e => e.text)).toEqual(texts);
    const stamps = read.map(e => msOf(e.created_at));
    expect(new Set(stamps).size).toBe(texts.length);
  });
});

describe('a rule text needs a title, not a body', () => {
  it('a title line alone is a whole rule', () => {
    expect(ruleTextProblem('Title only')).toBeUndefined();
    expect(ruleTextProblem('Title\nand the rule below it')).toBeUndefined();
  });

  it('empty text, or a title too long to scan, is still refused', () => {
    expect(ruleTextProblem('')).toBe('the rule text is empty.');
    expect(ruleTextProblem(' \n  ')).toBe('the rule text is empty.');
    expect(ruleTextProblem('x'.repeat(101))).toContain('the title line is 101 characters');
  });
});
