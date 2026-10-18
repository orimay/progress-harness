import type { Surreal } from 'surrealdb';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ArgvKind } from './argv.ts';
import { createMemDb } from './db/engine.ts';
import type { TopicRecord } from './db/schema.ts';
import { findMessageByShortId, insertMessage } from './db/messages.ts';
import { shortId } from './db/schema.ts';
import { listAllTopicEntries, topicLines } from './db/topics.ts';
import { runStep } from './step.ts';

/**
 * LOSSLESS MERGE AND SPLIT of overlapping rules (`37yibh26u5ctbtv03nsp`).
 *
 * User: a rule that overlaps another is merged "keeping all original context and tags from both",
 * then split if needed, "keeping (distributed) all original context and tags, lossless".
 * Asserted on the stored rows: every original non-blank line and every tag survives.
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

function idOf(entry: TopicRecord): string {
  return String(entry.id.id);
}

/** Every line a reader of the entry is told: text lines and the rule line, trimmed. */
function linesOf(entry: TopicRecord): string[] {
  return [...entry.text.split('\n'), entry.rule ?? ''].map(l => l.trim()).filter(l => l !== '');
}

async function only(): Promise<TopicRecord> {
  const all = await listAllTopicEntries(db);
  expect(all).toHaveLength(1);
  return all[0];
}

const A = { tags: ['test'], text: 'Tests are black-box only\nAssert what a caller sees.\nNever which branch ran.', rule: 'Assert only caller-visible results.' };
const B = { tags: ['test', 'ui'], text: 'Black-box tests for UI too\nRead the DOM text, not component state.', rule: 'Assert DOM text, not internals.' };

beforeEach(async () => {
  ({ db } = await createMemDb());
});

describe('AC1 — filing with mergeWith folds both rules into one, nothing lost', () => {
  it('keeps every line and tag of both rules in one stored entry', async () => {
    await step({ page: 'topic', ...A });
    const a = await only();
    const res = await step({ page: 'topic', ...B, mergeWith: [idOf(a)] });
    expect(res.code).toBe(0);
    const merged = await only();
    expect(new Set(merged.tags)).toEqual(new Set(['test', 'ui']));
    const lines = linesOf(merged);
    for (const line of [...linesOf({ ...a }), ...linesOf({ ...B, id: a.id } as TopicRecord)])
      expect(lines).toContain(line);
    // The surviving entry keeps the old handle, so ids already cited stay valid.
    expect(idOf(merged)).toBe(idOf(a));
  });

  it('merges three into one: two existing entries named at once', async () => {
    await step({ page: 'topic', ...A });
    await step({ page: 'topic', tags: ['ui'], text: 'UI text is plain words\nNo jargon.', rule: 'Write plain UI text.' });
    const ids = (await listAllTopicEntries(db)).map(idOf);
    const res = await step({ page: 'topic', ...B, mergeWith: ids, distinct: false });
    expect(res.code).toBe(0);
    const merged = await only();
    for (const line of ['Tests are black-box only', 'No jargon.', 'Write plain UI text.', 'Assert only caller-visible results.', 'Read the DOM text, not component state.'])
      expect(linesOf(merged)).toContain(line);
  });

  it('refuses an unknown mergeWith id and writes nothing', async () => {
    await step({ page: 'topic', ...A });
    const res = await step({ page: 'topic', ...B, mergeWith: ['tzzzzzz'] });
    expect(res.code).not.toBe(0);
    expect(res.out).toContain('tzzzzzz');
    const left = await only();
    expect(left.text).toBe(A.text);
  });
});

describe('AC1 — an overlapping rule filed without mergeWith is stopped, not duplicated', () => {
  it('refuses a near-restatement under a shared tag and names the entry to merge with', async () => {
    await step({ page: 'topic', ...A });
    const a = await only();
    const res = await step({
      page: 'topic',
      tags: ['test'],
      text: 'Tests are black-box only\nCheck outputs.',
      rule: 'Assert only caller-visible results, never internals.',
    });
    expect(res.code).not.toBe(0);
    expect(res.out).toContain(idOf(a));
    expect(res.out).toContain('mergeWith');
    await only();
  });

  it('files it as its own entry when the caller says it is distinct', async () => {
    await step({ page: 'topic', ...A });
    const res = await step({
      page: 'topic',
      tags: ['test'],
      text: 'Tests are black-box only\nCheck outputs.',
      rule: 'Assert only caller-visible results, never internals.',
      distinct: true,
    });
    expect(res.code).toBe(0);
    expect(await listAllTopicEntries(db)).toHaveLength(2);
  });

  it('files an unrelated rule under the same tag without asking', async () => {
    await step({ page: 'topic', ...A });
    const res = await step({ page: 'topic', tags: ['test'], text: 'Run the suite before completing', rule: 'Run npm test first.' });
    expect(res.code).toBe(0);
    expect(await listAllTopicEntries(db)).toHaveLength(2);
  });
});

describe('AC2 — a merged rule spanning two subjects splits with everything distributed', () => {
  const MIXED = {
    tags: ['test', 'ui'],
    text: 'Tests and UI text\nTests are black-box only.\nUI text is plain words.',
    rule: 'Black-box tests; plain UI text.',
  };

  it('splits into parts that together hold every line and tag of the original', async () => {
    await step({ page: 'topic', ...MIXED });
    const mixed = await only();
    const res = await step({
      page: 'topic',
      topicId: idOf(mixed),
      splitInto: [
        { tags: ['test'], text: 'Tests are black-box only.\nBlack-box tests; plain UI text.', rule: 'Assert only caller-visible results.' },
        { tags: ['ui'], text: 'UI text is plain words.\nTests and UI text', rule: 'Write plain UI text.' },
      ],
    });
    expect(res.code).toBe(0);
    const parts = await listAllTopicEntries(db);
    expect(parts).toHaveLength(2);
    expect(new Set(parts.flatMap(p => p.tags))).toEqual(new Set(['test', 'ui']));
    const lines = parts.flatMap(linesOf);
    for (const line of linesOf(mixed)) expect(lines).toContain(line);
  });

  it('refuses a split that drops a line, leaving the original untouched', async () => {
    await step({ page: 'topic', ...MIXED });
    const mixed = await only();
    const res = await step({
      page: 'topic',
      topicId: idOf(mixed),
      splitInto: [
        { tags: ['test'], text: 'Tests are black-box only.\nTests and UI text', rule: 'Black-box tests; plain UI text.' },
        { tags: ['ui'], text: 'UI rules', rule: 'Write plain UI text.' },
      ],
    });
    expect(res.code).not.toBe(0);
    expect(res.out).toContain('UI text is plain words.');
    const left = await only();
    expect(left.text).toBe(MIXED.text);
    expect(left.tags).toEqual(MIXED.tags);
  });

  it('refuses a split that drops a tag', async () => {
    await step({ page: 'topic', ...MIXED });
    const mixed = await only();
    const res = await step({
      page: 'topic',
      topicId: idOf(mixed),
      splitInto: [
        { tags: ['test'], text: 'Tests are black-box only.\nTests and UI text', rule: 'Black-box tests; plain UI text.' },
        { tags: ['test'], text: 'UI text is plain words.', rule: 'Write plain UI text.' },
      ],
    });
    expect(res.code).not.toBe(0);
    expect(res.out).toContain('"ui"');
    await only();
  });

  it('refuses a split that drops the rule line', async () => {
    await step({ page: 'topic', ...MIXED });
    const mixed = await only();
    const res = await step({
      page: 'topic',
      topicId: idOf(mixed),
      splitInto: [
        { tags: ['test'], text: 'Tests are black-box only.\nTests and UI text', rule: 'Assert results.' },
        { tags: ['ui'], text: 'UI text is plain words.', rule: 'Write plain UI text.' },
      ],
    });
    expect(res.code).not.toBe(0);
    expect(res.out).toContain(MIXED.rule);
    await only();
  });

  it('refuses a one-part split — that is an edit, not a split', async () => {
    await step({ page: 'topic', ...MIXED });
    const mixed = await only();
    const res = await step({
      page: 'topic',
      topicId: idOf(mixed),
      splitInto: [{ tags: ['test', 'ui'], text: MIXED.text, rule: MIXED.rule }],
    });
    expect(res.code).not.toBe(0);
    await only();
  });
});

describe('AC1 — triage files rules the same way', () => {
  async function triage(rule: Record<string, unknown>) {
    const msg = shortId((await insertMessage(db, 'black-box tests for UI too')).id);
    const res = await step({ page: 'triage', message: msg, role: 'triage', acs: [], no_work: true, reason: 'standing rule', rule });
    return { ...res, msg };
  }

  it('stops an overlapping rule and leaves the message open', async () => {
    await step({ page: 'topic', ...A });
    const a = await only();
    const res = await triage({ tags: ['test'], text: 'Tests are black-box only\nCheck outputs.', rule: 'Assert only caller-visible results, never internals.' });
    expect(res.code).not.toBe(0);
    expect(res.out).toContain(idOf(a));
    expect((await findMessageByShortId(db, res.msg))?.processed_at).toBeUndefined();
    await only();
  });

  it('merges with mergeWith, keeping every line and tag of both', async () => {
    await step({ page: 'topic', ...A });
    const a = await only();
    const res = await triage({ ...B, mergeWith: [idOf(a)] });
    expect(res.code).toBe(0);
    const merged = await only();
    expect(new Set(merged.tags)).toEqual(new Set(['test', 'ui']));
    for (const line of [...linesOf(a), ...topicLines(B)]) expect(linesOf(merged)).toContain(line);
  });
});
