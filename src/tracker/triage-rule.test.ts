import type { Surreal } from 'surrealdb';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ArgvKind } from './argv.ts';
import { createMemDb } from './db/engine.ts';
import {
  captureGuidance,
  findMessageByShortId,
  insertMessage,
  listUnprocessedMessages,
  markMessageProcessed,
} from './db/messages.ts';
import {
  addTopicEntry,
  editTopicEntry,
  listAllTopicEntries,
  listTopicEntriesFromSource,
  listTopicTags,
  regenerateGuidance,
} from './db/topics.ts';
import { shortId } from './db/schema.ts';
import { runStep } from './step.ts';

/**
 * TRIAGE FILES A STANDING RULE INTO THE TOPIC INDEX (`4tcemhcrir4x19vdhf3v`).
 *
 * The user's example: "all testing must be black-box only" is a rule for every later task, so
 * triage files it under a tag — an existing one when it fits, else a new one that follows
 * `{"help":"topic"}` — as a title line plus the full rule. Asserted on the index rows, not only on
 * the wording.
 */

const RULE_TEXT = 'Tests are black-box only\nAll testing must be black-box: assert behaviour, never internals.';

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

/** Triage the user's message as a rule-only message: zero-work close carrying the rule. */
async function triageRule(msgSid: string, rule: { tags: string[]; text: string } | { tags: string[]; text: string }[]) {
  return step({
    page: 'triage',
    message: msgSid,
    role: 'triage',
    acs: [],
    no_work: true,
    reason: 'standing rule, filed to the topic index',
    rule: Array.isArray(rule) ? rule.map(r => ({ rule: 'Follow it.', ...r })) : { rule: 'Follow it.', ...rule },
  });
}

let msgSid: string;

beforeEach(async () => {
  ({ db } = await createMemDb());
  msgSid = shortId((await insertMessage(db, 'all testing must be black-box only')).id);
});

describe('triage files a standing rule into the topic index', () => {
  it('the triage page offers the rule exit and lists the tags the index carries', async () => {
    await addTopicEntry(db, { tags: ['test'], text: 'Tests run in CI\nEvery suite runs on each push.' });
    const page = await step({ page: 'triage', message: msgSid, role: 'triage' });
    expect(page.code).toBe(0);
    expect(page.out).toContain('"rule":{"tags":["<tag>"]');
    expect(page.out).toContain('TAGS — reuse first');
    expect(page.out).toContain('"test" (1) — Tests run in CI');
  });

  it('reuses an existing tag: the entry lands beside the one already there, no new tag', async () => {
    await addTopicEntry(db, { tags: ['test'], text: 'Tests run in CI\nEvery suite runs on each push.' });

    const res = await triageRule(msgSid, { tags: ['test'], text: RULE_TEXT });
    expect(res.code).toBe(0);
    expect(res.out).toContain('rule filed under existing tag "test"');

    expect(await listTopicTags(db)).toEqual([{ tag: 'test', entries: 2 }]);
    const filed = (await listAllTopicEntries(db)).find(e => e.text === RULE_TEXT);
    expect(filed?.tags).toEqual(['test']);
    // The message itself is closed by the same call.
    expect((await findMessageByShortId(db, msgSid))?.processed_at).toBeDefined();
  });

  it('refuses an alias of an existing tag and names the one to reuse', async () => {
    await addTopicEntry(db, { tags: ['test'], text: 'Tests run in CI\nEvery suite runs on each push.' });

    const res = await triageRule(msgSid, { tags: ['tdd'], text: RULE_TEXT });
    expect(res.code).not.toBe(0);
    expect(res.out).toContain('same subject as the existing tag "test"');
    expect((await listAllTopicEntries(db)).map(e => e.text)).not.toContain(RULE_TEXT);
    expect((await findMessageByShortId(db, msgSid))?.processed_at).toBeUndefined();
  });

  it('coins a new lowercase-hyphenated tag when none fits', async () => {
    await addTopicEntry(db, { tags: ['mobile-app/ui'], text: 'Best UI ever\nWe strive for the best UI.' });

    const res = await triageRule(msgSid, { tags: ['test'], text: RULE_TEXT });
    expect(res.code).toBe(0);
    expect(res.out).toContain('rule filed under NEW tag "test"');
    const filed = (await listAllTopicEntries(db)).find(e => e.text === RULE_TEXT);
    expect(filed?.tags).toEqual(['test']);
    expect(filed?.text.split('\n')[0]).toBe('Tests are black-box only');
  });

  it.each([
    ['Black Box Testing', 'not a valid new tag'],
    ['Test', 'not a valid new tag'],
    ['misc', 'names no subject'],
    ['rules', 'names no subject'],
  ])('refuses the new tag %j (%s) and files nothing', async (tag, why) => {
    const res = await triageRule(msgSid, { tags: [tag], text: RULE_TEXT });
    expect(res.code).not.toBe(0);
    expect(res.out).toContain(why);
    expect(await listAllTopicEntries(db)).toEqual([]);
  });

  it('refuses empty text, or a title too long to scan', async () => {
    const empty = await triageRule(msgSid, { tags: ['test'], text: '  \n ' });
    expect(empty.code).not.toBe(0);
    expect(empty.out).toContain('the rule text is empty');

    const longTitle = await triageRule(msgSid, { tags: ['test'], text: `${'x'.repeat(101)}\nthe rule` });
    expect(longTitle.code).not.toBe(0);
    expect(longTitle.out).toContain('the title line is 101 characters');

    expect(await listAllTopicEntries(db)).toEqual([]);
  });
});

describe('several rules in one call', () => {
  const UI_RULE = 'Every control has a visible label\nNo icon-only button ships without a text label or tooltip.';

  it('files every entry, reusing and coining tags in the same call', async () => {
    await addTopicEntry(db, { tags: ['test'], text: 'Tests run in CI\nEvery suite runs on each push.' });
    const res = await triageRule(msgSid, [
      { tags: ['test'], text: RULE_TEXT },
      { tags: ['ui'], text: UI_RULE },
    ]);
    expect(res.code).toBe(0);
    expect(res.out).toContain('rule filed under existing tag "test"');
    expect(res.out).toContain('rule filed under NEW tag "ui"');
    expect(await listTopicTags(db)).toEqual([
      { tag: 'test', entries: 2 },
      { tag: 'ui', entries: 1 },
    ]);
  });

  it('files nothing when any one entry is refused, and names which', async () => {
    const res = await triageRule(msgSid, [
      { tags: ['test'], text: RULE_TEXT },
      { tags: ['tdd'], text: UI_RULE },
    ]);
    expect(res.code).not.toBe(0);
    expect(res.out).toContain('rule 2: "tdd" is the same subject as the existing tag "test"');
    expect(await listAllTopicEntries(db)).toEqual([]);
    expect((await findMessageByShortId(db, msgSid))?.processed_at).toBeUndefined();
  });
});

describe('the question trigger tag', () => {
  it('takes a rule even before anything is filed under it — code coined it, nobody coins it here', async () => {
    const res = await triageRule(msgSid, {
      tags: ['question'],
      text: 'The best UI/UX/DX/AX answers design questions\nIf a question is settled by striving for the best experience, that is the answer.',
    });
    expect(res.code).toBe(0);
    expect(res.out).toContain('rule filed under scope tag "question"');
    expect((await listAllTopicEntries(db)).map(e => e.tags)).toEqual([['question']]);
  });
});

describe('the all-work trigger tag (heczd4c1ch7s5a7hnla7)', () => {
  it('the triage page says a rule for all work goes under it, not under a subject tag', async () => {
    const page = await step({ page: 'triage', message: msgSid, role: 'triage' });
    expect(page.out).toContain('"all-work"');
    expect(page.out).toContain('every feature or bug fix');
    expect(page.out).toContain('not subject tag such as "test"');
  });

  it('takes a rule before anything is filed under it', async () => {
    const res = await triageRule(msgSid, { tags: ['all-work'], text: RULE_TEXT });
    expect(res.code).toBe(0);
    expect(res.out).toContain('rule filed under scope tag "all-work"');
  });
});

// Audit 6guqongt, 2026-10-22: 5 triage runs sent "acs" with a "task" object in one call and were refused.
describe('the ACs-first triage step', () => {
  it('says the "acs" call carries no task object', async () => {
    const page = await step({ page: 'triage', message: msgSid, role: 'triage' });
    expect(page.out).toContain('"acs" call = ACs only, no "task" object');
  });
});

describe('guidance the user wrote on the Harness Guidance tab', () => {
  it('asks the worker to split it into entries itself, with the tags the index carries', async () => {
    await addTopicEntry(db, { tags: ['test', 'ci'], text: 'Tests run in CI\nEvery suite runs on each push.' });
    // The guidance message is the queue head: the one `beforeEach` filed is out of the way.
    await markMessageProcessed(db, (await findMessageByShortId(db, msgSid))!.id);
    const guidance = shortId((await captureGuidance(db, 'all testing must be black-box only, and every button needs a label')).id);
    const page = await step({ page: 'triage', message: guidance, role: 'triage' });
    expect(page.code).toBe(0);
    expect(page.out).toContain('GUIDANCE FOR AGENTS');
    expect(page.out).toContain('Split it into topic-index entries YOURSELF');
    expect(page.out).toContain('ENTRIES — one per independent rule');
    expect(page.out).toContain('"test" (1) — Tests run in CI  · tags: test, ci');
    expect(page.out).toContain('TITLE — first line, 100 characters at most');
    expect(page.out).toContain(`{"page":"triage","message":"${guidance}","acs":[],"no_work":true,"reason":"guidance filed to topic index","rule":[{"tags":["<tag>"]`);
    // The generic standing-rule prompt is not printed a second time under the AC instructions.
    expect(page.out).not.toContain('States STANDING RULE');
  });

  // A guidance message read as a work request ("use skill X for reviews" → "build skill X") was
  // closed with a task and no entry, so the validators it was scoped to never got the rule.
  describe('closes only once an entry is filed from it', () => {
    const RULE = { tags: ['code-review'], text: 'Reviews use the review skill\nRun the code-review skill on the diff.', rule: 'Review with the code-review skill.' };
    async function guidanceAtHead(): Promise<string> {
      await markMessageProcessed(db, (await findMessageByShortId(db, msgSid))!.id);
      return shortId((await captureGuidance(db, 'use the code-review skill when reviewing', ['lane/validate'])).id);
    }
    const open = async (sid: string) => (await listUnprocessedMessages(db)).some(m => shortId(m.id) === sid);

    it('refuses a zero-work close that files no entry', async () => {
      const guidance = await guidanceAtHead();
      const res = await step({ page: 'triage', message: guidance, role: 'triage', acs: [], no_work: true, reason: 'nothing to do' });
      expect(res.code).not.toBe(0);
      expect(res.out).toMatch(/no topic entry is filed/);
      expect(await open(guidance)).toBe(true);
    });

    it('refuses "done" when its criteria went to a task and no entry was filed', async () => {
      const guidance = await guidanceAtHead();
      await step({ page: 'triage', message: guidance, role: 'triage', acs: ['A code review skill exists'] });
      const extract = await step({ page: 'triage', message: guidance, role: 'triage', ac: 1, triage: 'extract', ask: 'Build a review skill', verify: 'skill file exists', summary: 'Build a review skill', confirm: true });
      expect(extract.code, extract.out).toBe(0);
      const done = await step({ page: 'triage', message: guidance, role: 'triage', triage: 'done' });
      expect(done.code).not.toBe(0);
      expect(await open(guidance)).toBe(true);
      expect(await listTopicEntriesFromSource(db, (await findMessageByShortId(db, guidance))!.id)).toHaveLength(0);
    });

    it('closes "done" once the entry rides on the same call, scoped as the user asked', async () => {
      const guidance = await guidanceAtHead();
      await step({ page: 'triage', message: guidance, role: 'triage', acs: ['A code review skill exists'] });
      await step({ page: 'triage', message: guidance, role: 'triage', ac: 1, triage: 'extract', ask: 'Build a review skill', verify: 'skill file exists', summary: 'Build a review skill', confirm: true });
      const done = await step({ page: 'triage', message: guidance, role: 'triage', triage: 'done', rule: RULE });
      expect(done.code, done.out).toBe(0);
      expect(await open(guidance)).toBe(false);
      const [entry] = await listTopicEntriesFromSource(db, (await findMessageByShortId(db, guidance))!.id);
      expect((await listTopicTags(db)).map(t => t.tag)).toEqual(expect.arrayContaining(['code-review', 'lane/validate']));
      expect(entry?.text).toContain('Reviews use the review skill');
    });

    it('closes a zero-work verdict carrying the entry', async () => {
      const guidance = await guidanceAtHead();
      const res = await step({ page: 'triage', message: guidance, role: 'triage', acs: [], no_work: true, reason: 'guidance filed to topic index', rule: RULE });
      expect(res.code, res.out).toBe(0);
      expect(await open(guidance)).toBe(false);
    });
  });

  it('an ordinary message gets the generic standing-rule prompt, not the guidance one', async () => {
    const page = await step({ page: 'triage', message: msgSid, role: 'triage' });
    expect(page.out).toContain('States STANDING RULE');
    expect(page.out).not.toContain('GUIDANCE FOR AGENTS');
  });
});

describe('entries split from one guidance message stay linked to it', () => {
  const RULES = [
    { tags: ['test'], text: 'Tests are black-box only\nAssert what a caller observes, never internals.', rule: 'Assert only what a caller observes.' },
    { tags: ['a11y'], text: 'Every button has a label\nAn icon-only button carries an accessible name.', rule: 'Give every button an accessible name.' },
  ];

  /** Files RULES from one guidance message, the way a triage worker does, and returns it. */
  async function fileGuidance() {
    await markMessageProcessed(db, (await findMessageByShortId(db, msgSid))!.id);
    const message = await captureGuidance(db, 'all testing is black-box only, and every button needs a label');
    const res = await step({
      page: 'triage',
      message: shortId(message.id),
      role: 'triage',
      acs: [],
      no_work: true,
      reason: 'guidance filed to the topic index',
      rule: RULES,
    });
    expect(res.code, res.out).toBe(0);
    return message;
  }

  it('files two entries from one message and links both to it', async () => {
    const message = await fileGuidance();
    const entries = await listAllTopicEntries(db);
    expect(entries.map(e => e.text)).toEqual(RULES.map(r => r.text));
    expect(entries.map(e => String(e.source))).toEqual([String(message.id), String(message.id)]);
    expect((await listTopicEntriesFromSource(db, message.id)).map(e => e.text)).toEqual(RULES.map(r => r.text));
  });

  it('links nothing when the rule came from an ordinary message', async () => {
    expect((await triageRule(msgSid, RULES[0])).code).toBe(0);
    expect((await listAllTopicEntries(db)).map(e => e.source)).toEqual([undefined]);
  });

  it('regenerating removes every entry from the message and requeues the adjusted words as guidance', async () => {
    const message = await fileGuidance();
    await addTopicEntry(db, { tags: ['ci'], text: 'Tests run in CI\nEvery suite runs on each push.' });

    const again = await regenerateGuidance(db, message.id, 'all testing is black-box only');

    expect((await listAllTopicEntries(db)).map(e => e.text)).toEqual(['Tests run in CI\nEvery suite runs on each push.']);
    const queued = await listUnprocessedMessages(db);
    expect(queued.map(m => [m.text, m.guidance])).toEqual([['all testing is black-box only', true]]);
    expect(String(queued[0].id)).toBe(String(again.id));
  });

  it('a direct edit changes one entry\'s tags and text and leaves the other untouched', async () => {
    const message = await fileGuidance();
    const [first, second] = await listAllTopicEntries(db);

    const edited = await editTopicEntry(db, first.id, {
      tags: ['test', 'a11y'],
      text: 'Tests are black-box\nAssert only what a user can observe.',
    });
    expect(edited).toMatchObject({ entry: { tags: ['test', 'a11y'], text: 'Tests are black-box\nAssert only what a user can observe.' } });

    const [afterFirst, afterSecond] = await listAllTopicEntries(db);
    expect(String(afterFirst.source)).toBe(String(message.id));
    expect(afterSecond).toEqual(second);
  });

  it('a direct edit is refused on a twin tag or an empty text, and writes nothing', async () => {
    await fileGuidance();
    const [first] = await listAllTopicEntries(db);

    expect(await editTopicEntry(db, first.id, { tags: ['tdd'], text: first.text })).toEqual({
      refused: '"tdd" is the same subject as the existing tag "test" — reuse it.',
    });
    expect(await editTopicEntry(db, first.id, { tags: ['test'], text: '' })).toMatchObject({
      refused: 'the rule text is empty.',
    });
    expect((await listAllTopicEntries(db))[0]).toEqual(first);
  });
});

/**
 * A RULE-ONLY CLOSE IS AN OUTCOME (`agypz3eh4fl2rxx4wuaf`). Measured 2026-10-03: "findings must be
 * child tasks, marked as findings, ranked first" was closed as rule-only — nothing in the tracker
 * marks or ranks findings, so the work it asked for was never filed, and the chain page showed
 * the message as processed with "(none)" and no word of what became of it.
 */
describe('a message closed with only a rule', () => {
  it('the triage page says a rule the tracker must enforce is also work', async () => {
    const page = await step({ page: 'triage', message: msgSid, role: 'triage' });
    expect(page.out).toContain('Rule needs TRACKER or CODE to change before it can hold');
    expect(page.out).toContain('Then it is ALSO work: file task for that change');
  });

  it('the chain page prints the recorded outcome when no task is linked', async () => {
    expect((await triageRule(msgSid, { tags: ['test'], text: RULE_TEXT })).code).toBe(0);
    const chain = await step({ page: 'chain', message: msgSid });
    expect(chain.out).toContain('linked tasks: (none)');
    expect(chain.out).toContain('outcome: no task — standing rule, filed to the topic index (verdict by triage)');
  });
});
