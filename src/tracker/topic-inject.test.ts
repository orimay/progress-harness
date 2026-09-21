import type { Surreal } from 'surrealdb';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { TaskRecord } from './db/schema.ts';
import { ArgvKind } from './argv.ts';
import { createMemDb } from './db/engine.ts';
import { insertTask } from './db/tasks.ts';
import { addTopicEntry } from './db/topics.ts';
import { shortId } from './display.ts';
import { runStep } from './step.ts';

/**
 * INJECTING A TAGGED TOPIC'S CONTEXT INTO THE BRIEF (`b22yt0i1fo3z2yt7isaj`).
 *
 * The last half of the user's ask: "each task could look up once what is relevant, and load it
 * into context. We really need this, so that we didn't have to repeat over and over the same
 * rules, patterns, approaches". The store is `db/topics.ts` (`topic-index.test.ts`); judging and
 * tagging is `topic` + `task` (`topic-assign.test.ts`). Neither of those tells the NEXT worker
 * anything — and the next worker is the one that would otherwise be told the rule by hand.
 *
 * So what is pinned here is the TEXT: a worker that starts a task tagged `focus-assistant/ui`
 * must read the words filed under that tag, verbatim, without anyone restating them.
 */

const ZERO_EMBEDDING = new Array<number>(384).fill(0);
const ROOT = mkdtempSync(join(tmpdir(), 'harness-topic-inject-'));

const UI_TAG = 'focus-assistant/ui';
const UI_TEXT = 'We strive for the best UI/UX/DX/AX ever possible';
const PROSE_TAG = 'tracker/prose';
const PROSE_TEXT = 'Every word earns its place.';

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

async function seedTask(fields: Partial<TaskRecord> = {}): Promise<TaskRecord> {
  return insertTask(
    db,
    {
      title: 'restyle the focus assistant settings screen',
      summary: 'the settings screen of the focus assistant',
      verify: 'the screen matches the design system',
      ...fields,
    },
    { embedding: ZERO_EMBEDDING },
  );
}

beforeEach(async () => {
  process.env.GUIDE_PROJECT_ROOT = ROOT;
  ({ db } = await createMemDb());
});

afterEach(async () => {
  await db.close();
  vi.restoreAllMocks();
});

describe('starting a task that carries a topic', () => {
  it('hands the worker the context filed under that topic, without anyone restating it', async () => {
    await addTopicEntry(db, { tag: UI_TAG, text: UI_TEXT });
    const task = await seedTask({ tags: [UI_TAG] });

    const { code, out } = await step({ page: 'start', task: shortId(task.id) });
    expect(code).toBe(0);
    expect(out).toContain(UI_TEXT);
  });

  it('prints the entry VERBATIM, every line of a multi-line rule', async () => {
    const rule = 'Two rules, not one:\n  - never ship a screen without a dark mode\n  - AA contrast or it does not ship';
    await addTopicEntry(db, { tag: UI_TAG, text: rule });
    const task = await seedTask({ tags: [UI_TAG] });

    const { out } = await step({ page: 'start', task: shortId(task.id) });
    for (const line of rule.split('\n')) expect(out).toContain(line);
  });

  it('injects only the topics the task carries, not the whole index', async () => {
    await addTopicEntry(db, { tag: UI_TAG, text: UI_TEXT });
    await addTopicEntry(db, { tag: PROSE_TAG, text: PROSE_TEXT });
    const task = await seedTask({ tags: [UI_TAG] });

    const { out } = await step({ page: 'start', task: shortId(task.id) });
    expect(out).toContain(UI_TEXT);
    expect(out).not.toContain(PROSE_TEXT);
  });

  it('injects every entry under the tag, in authoring order', async () => {
    await addTopicEntry(db, { tag: UI_TAG, text: UI_TEXT });
    await addTopicEntry(db, { tag: UI_TAG, text: 'Touch targets are 44px or larger.' });
    const task = await seedTask({ tags: [UI_TAG] });

    const { out } = await step({ page: 'start', task: shortId(task.id) });
    expect(out).toContain(UI_TEXT);
    expect(out).toContain('Touch targets are 44px or larger.');
    expect(out.indexOf(UI_TEXT)).toBeLessThan(out.indexOf('Touch targets are 44px or larger.'));
  });

  it('injects each of several carried topics', async () => {
    await addTopicEntry(db, { tag: UI_TAG, text: UI_TEXT });
    await addTopicEntry(db, { tag: PROSE_TAG, text: PROSE_TEXT });
    const task = await seedTask({ tags: [UI_TAG, PROSE_TAG] });

    const { out } = await step({ page: 'start', task: shortId(task.id) });
    expect(out).toContain(UI_TEXT);
    expect(out).toContain(PROSE_TEXT);
  });

  it('puts the context above the dispatch brief, where a truncated page still carries it', async () => {
    await addTopicEntry(db, { tag: UI_TAG, text: UI_TEXT });
    const task = await seedTask({ tags: [UI_TAG] });

    const { out } = await step({ page: 'start', task: shortId(task.id) });
    // THE ASK still comes first — the standing rules sit between it and everything else.
    expect(out.indexOf('THE ASK')).toBeLessThan(out.indexOf(UI_TEXT));
    expect(out.indexOf(UI_TEXT)).toBeLessThan(out.indexOf('{"help":"start"}'));
  });

  it('reaches the worker that lands on the quality-review gate instead of the brief', async () => {
    await addTopicEntry(db, { tag: UI_TAG, text: UI_TEXT });
    const task = await seedTask({ tags: [UI_TAG], dx_notes: 'half of the screen is already done' });

    const { out } = await step({ page: 'start', task: shortId(task.id) });
    // That exit returns before the dispatch brief is ever printed.
    expect(out).toContain('Is this ready to start?');
    expect(out).toContain(UI_TEXT);
  });

  it('hands the same context to the validator reading the finished task', async () => {
    await addTopicEntry(db, { tag: UI_TAG, text: UI_TEXT });
    const task = await seedTask({ tags: [UI_TAG], state: 'validating' });

    const { out } = await step({ page: 'start', task: shortId(task.id) });
    expect(out).toContain('[validating]');
    expect(out).toContain(UI_TEXT);
  });

  it('names the correction call, so a wrong rule is fixed in the index and not worked around', async () => {
    await addTopicEntry(db, { tag: UI_TAG, text: UI_TEXT });
    const task = await seedTask({ tags: [UI_TAG] });

    const { out } = await step({ page: 'start', task: shortId(task.id) });
    expect(out).toContain('"clear":true');
  });

  it('stops restating the tag names the block above just printed in full', async () => {
    await addTopicEntry(db, { tag: UI_TAG, text: UI_TEXT });
    const task = await seedTask({ tags: [UI_TAG] });

    const { out } = await step({ page: 'start', task: shortId(task.id) });
    expect(out).not.toContain('this task carries');
    // The pointer at the index itself stays — there may be topics nobody has judged yet.
    expect(out).toContain(`{"page":"topic","task":"${shortId(task.id)}"}`);
  });
});

describe('a task the index has nothing for', () => {
  it('prints no standing-context block when the task carries no indexed tag', async () => {
    await addTopicEntry(db, { tag: UI_TAG, text: UI_TEXT });
    const task = await seedTask({ tags: ['triage/done'] });

    const { out } = await step({ page: 'start', task: shortId(task.id) });
    expect(out).not.toContain('STANDING CONTEXT');
    expect(out).not.toContain(UI_TEXT);
  });

  it('prints nothing at all when the task carries no tags', async () => {
    await addTopicEntry(db, { tag: UI_TAG, text: UI_TEXT });
    const task = await seedTask();

    const { out } = await step({ page: 'start', task: shortId(task.id) });
    expect(out).not.toContain('STANDING CONTEXT');
  });
});
