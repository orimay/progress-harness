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
 * TAG DESCRIPTIONS ARE OPT-IN (task h8c999dtsugqklajbx4m). Write: extract, capture, retag, topic
 * and skills take a new tag bare; "tagDescriptions" stores one in the `tag` table when sent. Read:
 * the extract/capture tag list shows names and counts; "showTagDescriptions": true adds meanings.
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

describe('a tag description is opt-in on write', () => {
  it('extract files a new tag bare, and stores a description when sent', async () => {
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

    await extract(1, { tags: ['board-layout'] });
    expect((await listAllTasks(db)).filter(t => t.tags.includes('board-layout'))).toHaveLength(1);
    expect(await listTagDescriptions(db)).toEqual({});

    await extract(2, { tags: ['board-footer'], tagDescriptions: { 'board-footer': 'the board footer' } });
    expect(await listTagDescriptions(db)).toEqual({ 'board-footer': 'the board footer' });
  });

  it('capture files a new tag bare, and stores a description when sent', async () => {
    expect((await capture(['webview'])).out).not.toContain('description');
    expect((await listAllTasks(db))[0]!.tags).toEqual(['webview']);

    await capture(['board-layout'], { tagDescriptions: { 'board-layout': 'how the board is laid out' } });
    expect(await listTagDescriptions(db)).toEqual({ 'board-layout': 'how the board is laid out' });
  });

  it('retag applies a new tag bare', async () => {
    await capture(['webview']);
    const sid = shortId((await listAllTasks(db))[0]!.id);
    expect((await step({ page: 'retag', tag: 'perf', tasks: [sid] })).out).toContain('✓ tag "perf" applied');
    expect((await listAllTasks(db))[0]!.tags).toEqual(['webview', 'perf']);
  });

  it('topic files under a new tag bare', async () => {
    expect((await step({ page: 'topic', tag: 'surreal', text: 'Rule one', rule: 'Follow it.' })).out).toContain('✓ filed under');
    expect((await listTopicTags(db)).find(t => t.tag === 'surreal')?.entries).toBe(1);
  });

  it('skills stores a new tag bare', async () => {
    await step({ page: 'skills', catalog: [{ name: 'dataviz', hash: 'a', description: 'charts' }] });
    expect((await step({ page: 'skills', tagged: { dataviz: { tags: ['make-chart'] } } })).out).toContain('✓ wrote 1 skill(s).');
  });
});

describe('a tag description is opt-in on read', () => {
  it('the capture tag list shows names and counts, and meanings only when asked', async () => {
    await capture(['webview'], { tagDescriptions: { webview: 'the board UI' } });
    await capture(['webview', 'webview']);

    const bare = await step({ page: 'capture', ask: 'Fix the header' });
    expect(bare.out).toContain('Tags (by usage): webview(2)');
    expect(bare.out).not.toContain('the board UI');

    const described = await step({ page: 'capture', ask: 'Fix the header', showTagDescriptions: true });
    expect(described.out).toContain('  webview(2) — the board UI');
  });
});

/** EVERY TAG IS SHOWN (task g96d7ofopdhcl8u5fydl): a tagger reuses only tags it sees, so the
 *  extract/capture list has no top-30 cap and keeps tags used once. */
describe('the tag list shows every tag', () => {
  it('capture and triage list all 35 tags, singletons included', async () => {
    const tags = Array.from({ length: 35 }, (_, i) => `area-${'abcdefghijklmnopqrstuvwxyz'[i % 26]!.repeat(3)}${i < 26 ? '' : 'x'}`);
    for (const tag of tags) await capture([tag]);
    await capture(['webview']);
    await capture(['webview'], { ask: 'Fix the board footer', summary: 'Board footer fix' });

    const cap = await step({ page: 'capture', ask: 'Fix the header' });
    const line = cap.out.split('\n').find(l => l.startsWith('Tags (by usage): '))!;
    expect(line.startsWith('Tags (by usage): webview(2), ')).toBe(true);
    for (const tag of tags) expect(line).toContain(`${tag}(1)`);

    const msgSid = shortId((await insertMessage(db, 'the board header is cut off')).id);
    await step({ page: 'triage', message: msgSid, role: 'triage', acs: ['Header shows in full'] });
    const tri = await step({ page: 'triage', message: msgSid, role: 'triage', ac: 1, triage: 'extract' });
    expect(tri.out).toContain(line);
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
