import type { Surreal } from 'surrealdb';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ArgvKind } from './argv.ts';
import { createMemDb } from './db/engine.ts';
import { insertMessage } from './db/messages.ts';
import { shortId } from './db/schema.ts';
import { listTagDescriptions } from './db/tags.ts';
import { listAllTasks } from './db/tasks.ts';
import { listTopicTags } from './db/topics.ts';
import { runStep } from './step.ts';

/**
 * A NEW TAG SAYS WHAT IT MEANS FROM THE START (task upp0m65dlluhqv36pnik). Extract, capture,
 * retag, topic and skills refuse a tag nobody carries yet unless the call describes it in
 * "tagDescriptions"; the description lands in the `tag` table. A tag already in use needs none.
 */

const ROOT = mkdtempSync(join(tmpdir(), 'harness-new-tag-root-'));
const ENV_KEYS = ['GUIDE_PROJECT_ROOT', 'HARNESS_WORKER'] as const;
let savedEnv: Partial<Record<(typeof ENV_KEYS)[number], string>>;
let db: Surreal;

async function step(payload: unknown): Promise<{ code: number; out: string }> {
  const lines: string[] = [];
  const log = vi.spyOn(console, 'log').mockImplementation((...args: unknown[]) => {
    lines.push(args.map(a => String(a)).join(' '));
  });
  const code = await runStep(db, JSON.stringify(payload), ArgvKind.requests);
  log.mockRestore();
  return { code, out: lines.join('\n') };
}

function capture(tags: string[], extra: Record<string, unknown> = {}): Promise<{ code: number; out: string }> {
  return step({
    page: 'capture',
    ask: `Fix the board header ${tags.join(' ')}`,
    summary: `Board header fix ${tags.join(' ')}`,
    verify: 'A test renders the header',
    tags,
    confirm: true,
    ignoreDuplicates: true,
    ...extra,
  });
}

/** The refusal names the tag and the exact map to send. */
function expectRefused(res: { out: string }, tag: string): void {
  expect(res.out).toContain(`new tag "${tag}" without a description. Nothing was written.`);
  expect(res.out).toContain(`"tagDescriptions": {"${tag}":"<what this tag means, one line>"}`);
}

beforeEach(async () => {
  savedEnv = Object.fromEntries(ENV_KEYS.map(k => [k, process.env[k]]));
  for (const k of ENV_KEYS) delete process.env[k];
  process.env.GUIDE_PROJECT_ROOT = ROOT;
  ({ db } = await createMemDb());
});

afterEach(async () => {
  await db.close();
  vi.restoreAllMocks();
  for (const k of ENV_KEYS) {
    if (savedEnv[k] === undefined) delete process.env[k];
    else process.env[k] = savedEnv[k];
  }
});

describe('a new tag needs a description', () => {
  it('extract refuses an undescribed new tag, files it described, and takes an existing tag bare', async () => {
    const msgSid = shortId((await insertMessage(db, 'the board header is cut off')).id);
    await step({ page: 'triage', message: msgSid, role: 'triage', acs: ['Header shows in full', 'Footer shows in full'] });
    const extract = (ac: number, extra: Record<string, unknown>) =>
      step({
        page: 'triage',
        message: msgSid,
        role: 'triage',
        ac,
        triage: 'extract',
        ask: `Show the board ${ac === 1 ? 'header' : 'footer'} in full`,
        verify: 'A test renders it',
        summary: `Board ${ac === 1 ? 'header' : 'footer'} shows in full`,
        confirm: true,
        ...extra,
      });

    expectRefused(await extract(1, { tags: ['board-layout'] }), 'board-layout');
    expect(await listAllTasks(db)).toEqual([]);

    await extract(1, { tags: ['board-layout'], tagDescriptions: { 'board-layout': 'how the board is laid out' } });
    expect(await listTagDescriptions(db)).toEqual({ 'board-layout': 'how the board is laid out' });

    const res = await extract(2, { tags: ['board-layout'] });
    expect(res.out).not.toContain('without a description');
    expect((await listAllTasks(db)).filter(t => t.tags.includes('board-layout'))).toHaveLength(2);
  });

  it('capture refuses an undescribed new tag, files it described, and takes an existing tag bare', async () => {
    expectRefused(await capture(['webview']), 'webview');
    expect(await listAllTasks(db)).toEqual([]);

    await capture(['webview'], { tagDescriptions: { webview: 'the board UI' } });
    expect(await listTagDescriptions(db)).toEqual({ webview: 'the board UI' });

    expect((await capture(['webview', 'webview'])).out).not.toContain('without a description');
    expect(await listAllTasks(db)).toHaveLength(2);
  });

  it('retag refuses an undescribed new tag, applies it described, and takes an existing tag bare', async () => {
    await capture(['webview'], { tagDescriptions: { webview: 'the board UI' } });
    const [task] = await listAllTasks(db);
    const sid = shortId(task!.id);

    expectRefused(await step({ page: 'retag', tag: 'perf', tasks: [sid] }), 'perf');
    expect((await listAllTasks(db))[0]!.tags).toEqual(['webview']);

    await step({ page: 'retag', tag: 'perf', tasks: [sid], tagDescriptions: { perf: 'speed and memory' } });
    expect((await listAllTasks(db))[0]!.tags).toEqual(['webview', 'perf']);
    expect((await listTagDescriptions(db)).perf).toBe('speed and memory');

    expect((await step({ page: 'retag', tag: 'webview', tasks: [sid] })).out).toContain('✓ tag "webview" applied');
  });

  it('topic refuses filing under an undescribed new tag, files it described, and takes an existing tag bare', async () => {
    expectRefused(await step({ page: 'topic', tag: 'surreal', text: 'Rule one', rule: 'Follow it.' }), 'surreal');
    expect(await listTopicTags(db)).toEqual([]);

    await step({ page: 'topic', tag: 'surreal', text: 'Rule one', rule: 'Follow it.', tagDescriptions: { surreal: 'the SurrealDB store' } });
    expect((await listTagDescriptions(db)).surreal).toBe('the SurrealDB store');

    expect((await step({ page: 'topic', tag: 'surreal', text: 'Rule two', rule: 'Follow it.' })).out).toContain('✓ filed under');
    expect((await listTopicTags(db)).find(t => t.tag === 'surreal')?.entries).toBe(2);
  });

  it('skills refuses an undescribed new tag, stores it described, and takes an existing tag bare', async () => {
    await step({
      page: 'skills',
      catalog: [
        { name: 'dataviz', hash: 'a', description: 'charts' },
        { name: 'pdf', hash: 'b', description: 'pdf files' },
      ],
    });

    expectRefused(await step({ page: 'skills', tagged: { dataviz: { tags: ['make-chart'] } } }), 'make-chart');
    expect((await step({ page: 'skills', tags: ['make-chart'] })).out).not.toContain('dataviz');

    await step({ page: 'skills', tagged: { dataviz: { tags: ['make-chart'] } }, tagDescriptions: { 'make-chart': 'draw a chart' } });
    expect((await listTagDescriptions(db))['make-chart']).toBe('draw a chart');

    expect((await step({ page: 'skills', tagged: { pdf: { tags: ['make-chart'] } } })).out).toContain('✓ wrote 1 skill(s).');
  });
});

/**
 * A TAG IS A SHARED TOPIC (task cumqe5yznfpmkwyfiiav). A new tag shaped like one task's label — an
 * id, a number, a test name, three words — is refused on extract, capture and retag even when
 * described, with the shape to send.
 */
describe('a new tag that names one task is refused', () => {
  function expectTaskUnique(res: { out: string }, tag: string): void {
    expect(res.out).toContain(`new tag "${tag}" names one task, not a topic.`);
    expect(res.out).toContain('one or two lowercase words, hyphen between, no digits');
  }

  it('capture refuses an id-, test- or phrase-shaped new tag, described or not, and files a topic tag', async () => {
    for (const tag of ['cumqe5yznfpmkwyfiiav', 'z_propagation_test', 'fix-line-42', 'retag-test-ax', 'Board', 'b']) {
      expectTaskUnique(await capture([tag], { tagDescriptions: { [tag]: 'one task' } }), tag);
    }
    expect(await listAllTasks(db)).toEqual([]);

    const res = await capture(['board-layout'], { tagDescriptions: { 'board-layout': 'how the board is laid out' } });
    expect(res.out).not.toContain('not a topic');
    expect((await listAllTasks(db))[0]!.tags).toEqual(['board-layout']);
  });

  it('retag refuses a task-unique new tag, and an existing tag of any shape still applies', async () => {
    await capture(['webview'], { tagDescriptions: { webview: 'the board UI' } });
    const sid = shortId((await listAllTasks(db))[0]!.id);

    expectTaskUnique(await step({ page: 'retag', tag: 'ax-test-retag', tasks: [sid], tagDescriptions: { 'ax-test-retag': 'x' } }), 'ax-test-retag');
    expect((await listAllTasks(db))[0]!.tags).toEqual(['webview']);

    await db.query("CREATE tag SET name = 'step-page-protocol', description = 'legacy three-word tag'");
    expect((await step({ page: 'retag', tag: 'step-page-protocol', tasks: [sid] })).out).toContain('✓ tag "step-page-protocol" applied');
  });

  it('extract refuses a task-unique new tag', async () => {
    const msgSid = shortId((await insertMessage(db, 'the board header is cut off')).id);
    await step({ page: 'triage', message: msgSid, role: 'triage', acs: ['Header shows in full'] });
    const res = await step({
      page: 'triage',
      message: msgSid,
      role: 'triage',
      ac: 1,
      triage: 'extract',
      ask: 'Show the board header in full',
      verify: 'A test renders it',
      summary: 'Board header shows in full',
      tags: ['header-msg-dni1'],
      tagDescriptions: { 'header-msg-dni1': 'x' },
      confirm: true,
    });
    expectTaskUnique(res, 'header-msg-dni1');
    expect(await listAllTasks(db)).toEqual([]);
  });

  it('the extract and capture tag lines say a tag is a reusable topic', async () => {
    const res = await step({ page: 'capture', ask: 'Fix the header' });
    expect(res.out).toContain('Tags: tag = reusable TOPIC many tasks share, never task, id or one-off detail.');
  });
});
