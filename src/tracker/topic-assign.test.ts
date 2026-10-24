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

// No `GUIDE_EMBEDDER`: this file runs steps in-process and only names `cli-main.ts` in a comment.

/**
 * SEARCHING THE TOPIC INDEX FOR A TASK, AND SETTING WHAT APPLIES (`cxvm3vihnhmjtdmq9zct`).
 *
 * The store this reads already exists (`db/topics.ts`, specced in `topic-index.test.ts`): context
 * filed under a SUBJECT, e.g. `mobile-app/ui`, so a standing rule is said once. What was
 * missing is the step between "the index exists" and "the worker is briefed from it" — the
 * moment a worker looks at the index, decides which subjects its task is actually about, and
 * says so by tagging the task. Injection of the tagged context is `topic-inject.test.ts`
 * (`b22yt0i1fo3z2yt7isaj`); nothing here prints a topic's context into a brief.
 *
 * The user's framing, verbatim: "like when LLM decides if it needs skills, based on their
 * description". So the page does not decide — it RANKS and DESCRIBES, and the worker judges. That
 * is why the candidate list shows every tag with a one-line description rather than silently
 * applying whatever scored above some number.
 *
 * Ranking under test is the LEXICAL half: `embed-model.ts` registers the real embedder only from
 * `cli-main.ts` and the extension's `activate`, never from tracker code, so every vector in this
 * suite is the zero vector and every cosine is NaN. The fallback is not a test affordance — a
 * VSIX install ships no model either — so it is the half that has to be pinned.
 */

const ZERO_EMBEDDING = new Array<number>(384).fill(0);
const ROOT = mkdtempSync(join(tmpdir(), 'harness-topic-assign-'));

/** The user's own example tag, and a second subject with no word in common with the task below —
 *  so a ranking that works and one that returns the table in write order look different. */
const UI_TAG = 'mobile-app/ui';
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

/** A task whose words overlap `mobile-app/ui` and not `tracker/prose`. */
async function seedTask(fields: Partial<TaskRecord> = {}): Promise<TaskRecord> {
  return insertTask(
    db,
    {
      title: 'restyle the mobile app settings screen',
      summary: 'the settings screen of the mobile app',
      verify: 'it looks right',
      ...fields,
    },
    { embedding: ZERO_EMBEDDING },
  );
}

async function seedIndex(): Promise<void> {
  await addTopicEntry(db, { tags: [UI_TAG], text: UI_TEXT });
  await addTopicEntry(db, { tags: [PROSE_TAG], text: PROSE_TEXT });
}

async function readTask(task: TaskRecord): Promise<TaskRecord> {
  const [rows] = await db.query<[TaskRecord[]]>('SELECT * FROM $id', { id: task.id });
  const row = rows?.[0];
  if (!row) throw new Error(`task ${task.id.toString()} vanished`);
  return row;
}

beforeEach(async () => {
  process.env.GUIDE_PROJECT_ROOT = ROOT;
  ({ db } = await createMemDb());
});

afterEach(async () => {
  await db.close();
  vi.restoreAllMocks();
});

describe('searching the index against one task', () => {
  it('ranks the topic whose subject the task is about above the one it is not', async () => {
    const task = await seedTask();
    await seedIndex();

    const { code, out } = await step({ page: 'topic', task: shortId(task.id) });
    expect(code).toBe(0);
    expect(out).toContain(UI_TAG);
    expect(out).toContain(PROSE_TAG);
    expect(out.indexOf(UI_TAG)).toBeLessThan(out.indexOf(PROSE_TAG));
  });

  it('describes each candidate, so relevance is judged from the context and not the slug', async () => {
    const task = await seedTask();
    await seedIndex();

    const { out } = await step({ page: 'topic', task: shortId(task.id) });
    // The first line of the tag's first entry — the "skill description" the worker reads.
    expect(out).toContain(UI_TEXT);
    expect(out).toContain(PROSE_TEXT);
  });

  it('hands over the assign call with the task id already filled in', async () => {
    const task = await seedTask();
    await seedIndex();

    const { out } = await step({ page: 'topic', task: shortId(task.id) });
    expect(out).toContain(`{"page":"topic","task":"${shortId(task.id)}","tags":[`);
  });

  it('marks what the task already carries instead of offering it again', async () => {
    const task = await seedTask({ tags: [UI_TAG] });
    await seedIndex();

    const { out } = await step({ page: 'topic', task: shortId(task.id) });
    expect(out).toContain(`already on this task: ${UI_TAG}`);
    // Still listed — a worker reviewing a task has to be able to see it was tagged — but the
    // assign line offers only what is not there yet.
    const assign = out.split('\n').find(l => l.includes('"tags":['));
    expect(assign).not.toContain(UI_TAG);
  });

  it('says the index is empty rather than ranking nothing', async () => {
    const task = await seedTask();
    const { code, out } = await step({ page: 'topic', task: shortId(task.id) });
    expect(code).toBe(0);
    expect(out).toContain('index is empty');
  });

  it('refuses a task id that names nothing, and writes nothing', async () => {
    await seedIndex();
    const { code, out } = await step({ page: 'topic', task: 'nosuchtask' });
    expect(code).toBe(1);
    expect(out).toContain('not found');
  });

  it('refuses a call that names both a task and a tag, naming which half does what', async () => {
    const task = await seedTask();
    await seedIndex();
    const { code, out } = await step({ page: 'topic', task: shortId(task.id), tag: UI_TAG });
    expect(code).toBe(1);
    expect(out).toContain('"task"');
    expect(out).toContain('"tag"');
  });
});

describe('setting the topics that apply', () => {
  it('attaches the tag, and a later read of the task shows it', async () => {
    const task = await seedTask();
    await seedIndex();

    const { code, out } = await step({
      page: 'topic',
      task: shortId(task.id),
      tags: [UI_TAG],
    });
    expect(code).toBe(0);
    expect(out).toContain(UI_TAG);

    const shown = await step({ page: 'show', task: shortId(task.id) });
    expect(shown.out).toContain(`tags: ${UI_TAG}`);
    expect((await readTask(task)).tags).toEqual([UI_TAG]);
  });

  it('adds to the tags a task already has — it never replaces them', async () => {
    const task = await seedTask({ tags: ['already/here'] });
    await seedIndex();

    await step({ page: 'topic', task: shortId(task.id), tags: [UI_TAG] });
    expect((await readTask(task)).tags).toEqual(['already/here', UI_TAG]);
  });

  it('sets several at once', async () => {
    const task = await seedTask();
    await seedIndex();

    await step({ page: 'topic', task: shortId(task.id), tags: [UI_TAG, PROSE_TAG] });
    expect((await readTask(task)).tags).toEqual([UI_TAG, PROSE_TAG]);
  });

  it('does not double a tag the task already carries (a retrying worker)', async () => {
    const task = await seedTask();
    await seedIndex();

    await step({ page: 'topic', task: shortId(task.id), tags: [UI_TAG] });
    const again = await step({ page: 'topic', task: shortId(task.id), tags: [UI_TAG] });
    expect(again.code).toBe(0);
    expect(again.out).toContain('already');
    expect((await readTask(task)).tags).toEqual([UI_TAG]);
  });

  it('refuses a tag that is not in the index, and applies NONE of the call', async () => {
    const task = await seedTask();
    await seedIndex();

    const { code, out } = await step({
      page: 'topic',
      task: shortId(task.id),
      tags: [UI_TAG, 'nobody/wrote-this'],
    });
    expect(code).toBe(1);
    expect(out).toContain('nobody/wrote-this');
    // Atomic: the good half of a half-wrong call must not land, or a retry doubles nothing and
    // the caller cannot tell what it is retrying.
    expect((await readTask(task)).tags).toEqual([]);
    expect(out).toContain(UI_TAG); // the index it could have meant, listed
  });
});

describe('the four moments the worker is told to look', () => {
  it('before starting a task — every matching unset tag, each with its description', async () => {
    // More tags than the three-name pointer shows, one already carried, one with no word in
    // common with the task: the listing holds every match, and nothing else.
    const matching = [
      { tag: 'mobile-app/settings', text: 'Settings rows keep their order.' },
      { tag: 'screen/layout', text: 'Every screen fits a phone without scrolling sideways.' },
      { tag: 'app/release', text: 'Bump the build number before a release.' },
      { tag: 'settings', text: 'A setting saves on change, never on a button.' },
    ];
    const unrelated = { tag: 'kitchen/recipes', text: 'Salt the water before the pasta goes in.' };
    const task = await seedTask({ tags: [UI_TAG] });
    await seedIndex();
    for (const { tag, text } of [...matching, unrelated]) await addTopicEntry(db, { tags: [tag], text });
    const sid = shortId(task.id);

    const { out } = await step({ page: 'start', task: sid });
    const listing = out.slice(out.indexOf('Topics matching this task.'));
    expect(listing).toContain('{"page":"topic","tag":"<tag>"}');
    for (const { tag, text } of matching) {
      const row = listing.split('\n').find(l => l.trimStart().startsWith(`${tag} `));
      expect(row, tag).toContain(text);
    }
    // Not the carried tag (its rules are printed in full above), and nothing with no match.
    for (const absent of [UI_TAG, PROSE_TAG, unrelated.tag]) expect(listing).not.toContain(absent);
    // The set call offers exactly the listed tags.
    const assign = listing.split('\n').find(l => l.includes('"tags":['));
    expect(assign).toContain(`{"page":"topic","task":"${sid}","tags":[`);
    for (const { tag } of matching) expect(assign).toContain(JSON.stringify(tag));
  });

  it('before starting a task with no matching tag — no topic listing at all', async () => {
    const task = await seedTask({ tags: [UI_TAG] });
    await seedIndex();
    await addTopicEntry(db, { tags: ['kitchen/recipes'], text: 'Salt the water before the pasta goes in.' });
    const { out } = await step({ page: 'start', task: shortId(task.id) });
    expect(out).not.toContain('Topics');
    expect(out).not.toContain('kitchen/recipes');
  });

  it('after reviewing it', async () => {
    const task = await seedTask();
    await seedIndex();
    const { out } = await step({ page: 'show', task: shortId(task.id) });
    expect(out).toContain(`{"page":"topic","task":"${shortId(task.id)}"}`);
  });

  it('when extending its context', async () => {
    const task = await seedTask();
    await seedIndex();
    const { out } = await step({
      page: 'enrich',
      task: shortId(task.id),
      note: 'the settings screen also has a dark mode',
    });
    expect(out).toContain(`{"page":"topic","task":"${shortId(task.id)}"}`);
  });

  it('when a tag is added', async () => {
    const task = await seedTask();
    await seedIndex();
    const { out } = await step({
      page: 'retag',
      tag: 'mobile-app/ui',
      tasks: [shortId(task.id)],
    });
    expect(out).toContain(`{"page":"topic","task":"${shortId(task.id)}"}`);
  });

  it('stays silent on every one of them while the index is empty', async () => {
    const task = await seedTask();
    const sid = shortId(task.id);
    for (const payload of [
      { page: 'start', task: sid },
      { page: 'show', task: sid },
      { page: 'enrich', task: sid, note: 'a note' },
      { page: 'retag', tag: 'some/tag', tasks: [sid] },
    ]) {
      const { out } = await step(payload);
      expect(out).not.toContain(`{"page":"topic","task":"${sid}"}`);
      expect(out).not.toContain('{"page":"topic","tag":"<tag>"}');
    }
  });
});

describe('the page is reachable the way every other page is', () => {
  it('names the two task fields in its help', async () => {
    const { out } = await step({ help: 'topic' });
    expect(out).toContain('"task"');
    expect(out).toContain('"tags"');
  });

  it('refuses a field it does not read, listing the ones it does', async () => {
    const task = await seedTask();
    const { code, out } = await step({ page: 'topic', task: shortId(task.id), note: 'wrong page' });
    expect(code).toBe(1);
    expect(out).toContain('the "topic" page does not accept "note"');
  });
});
