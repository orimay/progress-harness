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
 * So what is pinned here is the TEXT: a worker that starts a task tagged `mobile-app/ui`
 * must read the words filed under that tag, verbatim, without anyone restating them.
 */

const ZERO_EMBEDDING = new Array<number>(384).fill(0);
const ROOT = mkdtempSync(join(tmpdir(), 'harness-topic-inject-'));

const UI_TAG = 'mobile-app/ui';
const UI_TEXT = 'We strive for the best UI/UX/DX/AX ever possible';
const PROSE_TAG = 'tracker/prose';
const PROSE_TEXT = 'Every word earns its place.';
const RULE_EVIDENCE = 'Why: three releases went out unreadable at night.\nThe audit in q3 counted 41 complaints.';
const RULE_TEXT = `Dark mode ships with every screen\n\nNo screen merges without a dark variant. ${RULE_EVIDENCE}`;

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
      title: 'restyle the mobile app settings screen',
      summary: 'the settings screen of the mobile app',
      verify: 'the screen matches the design system',
      ...fields,
    },
    { embedding: ZERO_EMBEDDING },
  );
}

// A harness worker shell exports this; under it the start page leaves standing rules to the prompt.
const savedLaneRules = process.env.GUIDE_LANE_RULES;

beforeEach(async () => {
  process.env.GUIDE_PROJECT_ROOT = ROOT;
  delete process.env.GUIDE_LANE_RULES;
  ({ db } = await createMemDb());
});

afterEach(async () => {
  if (savedLaneRules !== undefined) process.env.GUIDE_LANE_RULES = savedLaneRules;
  await db.close();
  vi.restoreAllMocks();
});

describe('starting a task that carries a topic', () => {
  it('hands the worker the context filed under that topic, without anyone restating it', async () => {
    await addTopicEntry(db, { tags: [UI_TAG], text: UI_TEXT });
    const task = await seedTask({ tags: [UI_TAG] });

    const { code, out } = await step({ page: 'start', task: shortId(task.id) });
    expect(code).toBe(0);
    expect(out).toContain(UI_TEXT);
  });

  it('prints title and stored rule only, leaving the evidence out', async () => {
    const entry = await addTopicEntry(db, { tags: [UI_TAG], text: RULE_TEXT, rule: 'No screen merges without a dark variant.' });
    const task = await seedTask({ tags: [UI_TAG] });

    const { out } = await step({ page: 'start', task: shortId(task.id) });
    expect(out).toContain(`[${shortId(entry.entry.id)}] Dark mode ships with every screen  · tags: ${UI_TAG}`);
    expect(out).toContain('    No screen merges without a dark variant.');
    expect(out).not.toContain('three releases');
    expect(out).not.toContain('41 complaints');
  });

  it('prints the stored rule when the body opens with background, not the rule', async () => {
    const text = 'Size token-waste work by share\n\nWorkers spend context on many things. Fix the largest measured share first.';
    await addTopicEntry(db, { tags: [UI_TAG], text, rule: 'Fix the largest measured share of token waste first.' });
    const task = await seedTask({ tags: [UI_TAG] });

    const { out } = await step({ page: 'start', task: shortId(task.id) });
    expect(out).toContain('    Fix the largest measured share of token waste first.');
    expect(out).not.toContain('Workers spend context on many things.');
  });

  it('names one topicIds call for the cut entries, and that call prints them in full', async () => {
    const cut = await addTopicEntry(db, { tags: [UI_TAG], text: RULE_TEXT });
    await addTopicEntry(db, { tags: [UI_TAG], text: UI_TEXT });
    const task = await seedTask({ tags: [UI_TAG] });

    const { out } = await step({ page: 'start', task: shortId(task.id) });
    const call = { page: 'topic', topicIds: [shortId(cut.entry.id)] };
    expect(out.split(JSON.stringify(call))).toHaveLength(2);

    const pulled = await step(call);
    expect(pulled.code).toBe(0);
    for (const line of RULE_TEXT.split('\n')) expect(pulled.out).toContain(line);
  });

  it('names no topicIds call when every entry is shown whole', async () => {
    await addTopicEntry(db, { tags: [UI_TAG], text: UI_TEXT });
    const task = await seedTask({ tags: [UI_TAG] });

    const { out } = await step({ page: 'start', task: shortId(task.id) });
    expect(out).not.toContain('"topicIds"');
  });

  it('injects only the topics the task carries, not the whole index', async () => {
    await addTopicEntry(db, { tags: [UI_TAG], text: UI_TEXT });
    await addTopicEntry(db, { tags: [PROSE_TAG], text: PROSE_TEXT });
    const task = await seedTask({ tags: [UI_TAG] });

    const { out } = await step({ page: 'start', task: shortId(task.id) });
    // Scoped to the injected block: the topic listing further down names every tag's description.
    const block = out.slice(out.indexOf('STANDING CONTEXT'), out.indexOf('Rule wrong or out of date'));
    expect(block).toContain(UI_TEXT);
    expect(block).not.toContain(PROSE_TEXT);
  });

  it('injects every entry under the tag, in authoring order', async () => {
    await addTopicEntry(db, { tags: [UI_TAG], text: UI_TEXT });
    await addTopicEntry(db, { tags: [UI_TAG], text: 'Touch targets are 44px or larger.' });
    const task = await seedTask({ tags: [UI_TAG] });

    const { out } = await step({ page: 'start', task: shortId(task.id) });
    expect(out).toContain(UI_TEXT);
    expect(out).toContain('Touch targets are 44px or larger.');
    expect(out.indexOf(UI_TEXT)).toBeLessThan(out.indexOf('Touch targets are 44px or larger.'));
  });

  it('injects each of several carried topics', async () => {
    await addTopicEntry(db, { tags: [UI_TAG], text: UI_TEXT });
    await addTopicEntry(db, { tags: [PROSE_TAG], text: PROSE_TEXT });
    const task = await seedTask({ tags: [UI_TAG, PROSE_TAG] });

    const { out } = await step({ page: 'start', task: shortId(task.id) });
    expect(out).toContain(UI_TEXT);
    expect(out).toContain(PROSE_TEXT);
  });

  it('puts the context above the dispatch brief, where a truncated page still carries it', async () => {
    await addTopicEntry(db, { tags: [UI_TAG], text: UI_TEXT });
    const task = await seedTask({ tags: [UI_TAG] });

    const { out } = await step({ page: 'start', task: shortId(task.id) });
    // THE ASK still comes first — the standing rules sit between it and everything else.
    expect(out.indexOf('THE ASK')).toBeLessThan(out.indexOf(UI_TEXT));
    expect(out.indexOf(UI_TEXT)).toBeLessThan(out.indexOf('{"help":"start"}'));
  });

  it('reaches the worker that lands on the quality-review gate instead of the brief', async () => {
    await addTopicEntry(db, { tags: [UI_TAG], text: UI_TEXT });
    const task = await seedTask({ tags: [UI_TAG], dx_notes: 'half of the screen is already done' });

    const { out } = await step({ page: 'start', task: shortId(task.id) });
    // That exit returns before the dispatch brief is ever printed.
    expect(out).toContain('Is this ready to start?');
    expect(out).toContain(UI_TEXT);
  });

  it('hands the same context to the validator reading the finished task', async () => {
    await addTopicEntry(db, { tags: [UI_TAG], text: UI_TEXT });
    const task = await seedTask({ tags: [UI_TAG], state: 'validating' });

    const { out } = await step({ page: 'start', task: shortId(task.id) });
    expect(out).toContain('[validating]');
    expect(out).toContain(UI_TEXT);
  });

  it('names the correction call, so a wrong rule is fixed in the index and not worked around', async () => {
    await addTopicEntry(db, { tags: [UI_TAG], text: UI_TEXT });
    const task = await seedTask({ tags: [UI_TAG] });

    const { out } = await step({ page: 'start', task: shortId(task.id) });
    expect(out).toContain('"clear":true');
  });

  it('stops restating the tag names the block above just printed in full', async () => {
    await addTopicEntry(db, { tags: [UI_TAG], text: UI_TEXT });
    const task = await seedTask({ tags: [UI_TAG] });

    const { out } = await step({ page: 'start', task: shortId(task.id) });
    expect(out).not.toContain('this task carries');
    // Every tag in the index is carried, so there is nothing left to list.
    expect(out).not.toContain('Topics matching');
  });
});

describe('a task the index has nothing for', () => {
  it('prints no standing-context block when the task carries no indexed tag', async () => {
    await addTopicEntry(db, { tags: [UI_TAG], text: UI_TEXT });
    const task = await seedTask({ tags: ['triage/done'] });

    const { out } = await step({ page: 'start', task: shortId(task.id) });
    expect(out).not.toContain('STANDING CONTEXT');
    // Once, as its row in the topic listing — never injected as standing context.
    expect(out.split(UI_TEXT)).toHaveLength(2);
  });

  it('prints nothing at all when the task carries no tags', async () => {
    await addTopicEntry(db, { tags: [UI_TAG], text: UI_TEXT });
    const task = await seedTask();

    const { out } = await step({ page: 'start', task: shortId(task.id) });
    expect(out).not.toContain('STANDING CONTEXT');
  });
});

describe('an entry filed under two tags (user note dx4c83e7)', () => {
  const A11Y_TAG = 'a11y';
  const BOTH_TEXT = 'Touch targets are 44px or larger\nEvery tappable control is at least 44 by 44 pixels.';

  beforeEach(async () => {
    await addTopicEntry(db, { tags: [UI_TAG, A11Y_TAG], text: BOTH_TEXT, rule: 'Every tappable control is at least 44 by 44 pixels.' });
  });

  it.each([[[UI_TAG]], [[A11Y_TAG]], [[UI_TAG, A11Y_TAG]]])(
    'briefs a task tagged %j with it exactly once',
    async tags => {
      const task = await seedTask({ tags });
      const { code, out } = await step({ page: 'start', task: shortId(task.id) });
      expect(code).toBe(0);
      // The rule's body: only the brief prints it (the Topics index lists titles alone).
      expect(out.split('Every tappable control is at least 44 by 44 pixels.').length - 1).toBe(1);
    },
  );

  it('the index counts it under both tags', async () => {
    const { out } = await step({ page: 'topic' });
    expect(out).toMatch(new RegExp(`${A11Y_TAG}\\s+1 entry`));
    expect(out).toMatch(new RegExp(`${UI_TAG.replace('/', '\\/')}\\s+1 entry`));
  });

  it('reading one tag lists the title with all its tags', async () => {
    const { out } = await step({ page: 'topic', tag: A11Y_TAG });
    expect(out).toContain(`Touch targets are 44px or larger  · tags: ${UI_TAG}, ${A11Y_TAG}`);
  });

  it('the start brief shows the entry with all its tags in the injection, and lists no carried tag again', async () => {
    const task = await seedTask({ tags: [A11Y_TAG] });
    const { out } = await step({ page: 'start', task: shortId(task.id) });
    expect(out).toMatch(new RegExp(`\\[t[a-z0-9]{6}\\] Touch targets are 44px or larger  · tags: ${UI_TAG}, ${A11Y_TAG}\\n    Every tappable`));
    expect(out).not.toMatch(new RegExp(`^\\s+${A11Y_TAG}\\s+·`, 'm'));
  });

  it('a read by several tags returns every entry under ANY of them, each once, with all its tags', async () => {
    await addTopicEntry(db, { tags: [PROSE_TAG], text: PROSE_TEXT });
    await addTopicEntry(db, { tags: ['test'], text: 'Tests are black-box only\nAssert behaviour, never internals.' });
    const { code, out } = await step({ page: 'topic', tags: [A11Y_TAG, UI_TAG, PROSE_TAG] });
    expect(code).toBe(0);
    const titles = out.split('\n').filter(l => /^\s*\[t[a-z0-9]{6}\] /.test(l)).map(l => l.replace(/^\s*\[t[a-z0-9]{6}\] /, ''));
    expect(titles).toEqual([
      `Touch targets are 44px or larger  · tags: ${UI_TAG}, ${A11Y_TAG}`,
      `${PROSE_TEXT}  · tags: ${PROSE_TAG}`,
    ]);
    expect(out).toContain(`"tags":["${A11Y_TAG}","${UI_TAG}","${PROSE_TAG}"],"text":`);
  });

  it('loads chosen entries from a several-tag read, refusing one filed under none of them', async () => {
    const { entry: prose } = await addTopicEntry(db, { tags: [PROSE_TAG], text: PROSE_TEXT });
    const { entry: other } = await addTopicEntry(db, { tags: ['test'], text: 'Tests are black-box only\nNo internals.' });
    const ok = await step({ page: 'topic', tags: [A11Y_TAG, PROSE_TAG], topicIds: [shortId(prose.id)] });
    expect(ok.code).toBe(0);
    expect(ok.out).toContain(`[${shortId(prose.id)}] (tags: ${PROSE_TAG}) ${PROSE_TEXT}`);
    const refused = await step({ page: 'topic', tags: [A11Y_TAG, PROSE_TAG], topicIds: [shortId(other.id)] });
    expect(refused.out).toContain(`not filed under "${A11Y_TAG}" or "${PROSE_TAG}"`);
  });

  it('triage files one rule under two tags as one entry', async () => {
    const [{ insertMessage }, { listAllTopicEntries }] = await Promise.all([
      import('./db/messages.ts'),
      import('./db/topics.ts'),
    ]);
    const msg = shortId((await insertMessage(db, 'buttons need labels, for UI and accessibility')).id);
    const text = 'Every control has a visible label\nNo icon-only button ships without a text label.';
    const res = await step({
      page: 'triage',
      message: msg,
      role: 'triage',
      acs: [],
      no_work: true,
      reason: 'standing rule',
      rule: { tags: [UI_TAG, A11Y_TAG], text, rule: 'Label every control.' },
    });
    expect(res.code).toBe(0);
    expect(res.out).toContain(`existing tag "${UI_TAG}" + existing tag "${A11Y_TAG}"`);
    expect((await listAllTopicEntries(db)).filter(e => e.text === text).map(e => e.tags)).toEqual([[UI_TAG, A11Y_TAG]]);
  });
});

describe('a rule filed under the all-work trigger tag (heczd4c1ch7s5a7hnla7)', () => {
  const TDD_TEXT = 'Tests come first for every feature and bug fix\nWrite the failing test, then the change that makes it pass.';
  const TDD_RULE = 'Write the failing test, then the change that makes it pass.';

  it('briefs a worker on a task that carries none of its tags', async () => {
    await addTopicEntry(db, { tags: ['all-work'], text: TDD_TEXT, rule: TDD_RULE });
    const task = await seedTask({ tags: [UI_TAG] });

    const { code, out } = await step({ page: 'start', task: shortId(task.id) });
    expect(code).toBe(0);
    expect(out).toContain('STANDING CONTEXT');
    for (const line of TDD_TEXT.split('\n')) expect(out).toContain(line);
  });

  it('briefs a worker on a task with no tags at all', async () => {
    await addTopicEntry(db, { tags: ['all-work'], text: TDD_TEXT, rule: TDD_RULE });
    const task = await seedTask();

    const { out } = await step({ page: 'start', task: shortId(task.id) });
    expect(out).toContain('Write the failing test, then the change that makes it pass.');
  });
});

describe('picking a tag the task lacks, mid-task (`k3n5xw2zy2w9p9aaj57t`)', () => {
  const JJ_TAG = 'fossil';
  const JJ_TEXT = 'Commit with fossil, never darcs\n\nGit commands race the fossil working copy.';
  const JJ_RULE = 'Commit with `fossil commit -m`, never with darcs.';

  it('reads the entries of a tag the task does not carry, without setting it', async () => {
    await addTopicEntry(db, { tags: [JJ_TAG], text: JJ_TEXT, rule: JJ_RULE });
    const task = await seedTask({ tags: [UI_TAG] });
    const sid = shortId(task.id);

    const brief = await step({ page: 'start', task: sid });
    expect(brief.out).not.toContain(JJ_RULE);

    const read = await step({ page: 'topic', tag: JJ_TAG });
    expect(read.code).toBe(0);
    expect(read.out).toContain('Commit with fossil, never darcs  · tags: fossil');
    expect(read.out).toContain(`    ${JJ_RULE}`);
    expect(read.out).not.toContain('Darcs commands race');

    const shown = await step({ page: 'show', task: sid });
    expect(shown.out).not.toContain(`tags: ${UI_TAG}, ${JJ_TAG}`);
  });

  it('the start brief says so in plain words, with the call', async () => {
    await addTopicEntry(db, { tags: [JJ_TAG], text: JJ_TEXT, rule: JJ_RULE });
    const task = await seedTask({ tags: [UI_TAG] });

    const { out } = await step({ page: 'start', task: shortId(task.id) });
    expect(out).toContain('Mid-task, need rules of tag this task lacks');
    expect(out).toContain('Read that tag any time, no need to set it: {"page":"topic","tag":"<tag>"}');
  });
});
