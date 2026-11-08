import { SEED } from './recipes/seed.ts';
import type { Surreal } from 'surrealdb';
import { beforeEach, expect, test, vi } from 'vitest';
import { ArgvKind } from './argv.ts';
import { createMemDb } from './db/engine.ts';
import { applySchema } from './db/schema.ts';
import { listAllTopicEntries } from './db/topics.ts';
import { runStep } from './step.ts';

/**
 * TAG ALIASES ARE DATA (`b8c7b8yrf6p6qfn60hcr`): the words topics.ts once hardcoded as one subject
 * (`ux` → `ui`, the VCS name/`version-control` → `vcs`, `tdd` → `test`) are seeded once onto `tag.aliases`,
 * and the `tag-alias` page edits them — topic filing reads them with no code change.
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

const fileRule = (tag: string) =>
  step({ page: 'topic', tag, text: `Rule under ${tag}`, rule: 'Follow it.', tagDescriptions: { [tag]: `about ${tag}` } });

beforeEach(async () => {
  ({ db } = await createMemDb());
});

test('the seed aliases are tag rows, read by the page', async () => {
  expect((await step({ page: 'tag-alias', tag: 'vcs' })).out).toContain(`"vcs" aliases: "${SEED.vcs.name}", "version-control".`);
  expect((await step({ page: 'tag-alias', tag: 'ui' })).out).toContain('"ui" aliases: "ux".');
  expect((await step({ page: 'tag-alias', tag: 'test' })).out).toContain('"test" aliases: "tdd".');
});

test('a seed alias removed stays removed when the schema is applied again', async () => {
  expect((await step({ page: 'tag-alias', tag: 'test', remove: ['tdd'] })).code).toBe(0);
  await db.query("UPSERT schema_version:current SET hash = 'older-build'");
  await applySchema(db);

  expect((await step({ page: 'tag-alias', tag: 'test' })).out).toContain('"test" has no aliases.');
});

test('an alias added on the page is refused as a new tag, naming the tag, with no code change', async () => {
  expect((await fileRule('test')).code).toBe(0);
  expect((await fileRule('testing')).code).toBe(0);
  await db.query('DELETE topic WHERE tags.name CONTAINS "testing"; DELETE tag WHERE name = "testing"');

  const added = await step({ page: 'tag-alias', tag: 'test', add: ['testing'] });
  expect(added.code).toBe(0);
  expect(added.out).toContain('✓ "test" aliases: "tdd", "testing".');

  const refused = await fileRule('testing');
  expect(refused.code).not.toBe(0);
  expect(refused.out).toContain('"testing" is the same subject as the existing tag "test" — reuse it.');
  expect((await listAllTopicEntries(db)).map(e => e.tags)).toEqual([['test']]);
});

test('an alias removed on the page can be filed as its own tag again', async () => {
  await step({ page: 'tag-alias', tag: 'ui', remove: ['ux'] });

  expect((await fileRule('ux')).code).toBe(0);
});

test('the page refuses an unknown tag, a scope tag, a tag as alias, and an alias another tag holds', async () => {
  await fileRule('perf');
  const cases: [Record<string, unknown>, string][] = [
    [{ tag: 'nope', add: ['x'] }, 'no tag "nope".'],
    [{ tag: 'all-work', add: ['x'] }, '"all-work" is a scope tag'],
    [{ tag: 'test', add: ['perf'] }, '"perf" is a tag itself'],
    [{ tag: 'test', add: [SEED.vcs.name] }, `"${SEED.vcs.name}" is already an alias of "vcs"`],
  ];
  for (const [payload, refusal] of cases) {
    const res = await step({ page: 'tag-alias', ...payload });
    expect(res.code).not.toBe(0);
    expect(res.out).toContain(refusal);
  }
  expect((await step({ page: 'tag-alias', tag: 'test' })).out).toContain('"test" aliases: "tdd".');
});
