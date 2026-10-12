import type { Surreal } from 'surrealdb';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ArgvKind } from './argv.ts';
import { createMemDb } from './db/engine.ts';
import { insertTask } from './db/tasks.ts';
import { listAllTopicEntries } from './db/topics.ts';
import { runStep } from './step.ts';

/**
 * THE PER-TAG TOPIC INDEX (`zpol7yxjmyvephj4u5sb`).
 *
 * The user's ask: a thing said ONCE — "We strive for the best UI/UX/DX/AX ever possible" — filed
 * under the subject it is about (`mobile-app/ui`), so it does not have to be repeated on
 * every task that touches it.
 *
 * What these specs pin down, one group per acceptance criterion:
 *   1. context is authored under a tag and read back BYTE-IDENTICAL, with no task anywhere in the
 *      database — the index is keyed by subject, not by task;
 *   2. the index enumerates itself: every tag that has context, with how much it carries;
 *   3. a wrong entry is removable by a stable handle, so the index is correctable.
 *
 * Plus the two properties that make it safe to write to from a retrying agent: appending never
 * overwrites, and re-sending identical text does not double the rule.
 *
 * Read-back is asserted against the PAGE OUTPUT, not against the row — a store the guide CLI
 * cannot return is not reachable, which is what the done-when actually demands.
 */

const ZERO_EMBEDDING = new Array<number>(384).fill(0);

/** The user's own example, apostrophe-free but slash-bearing — both the tag and the text are the
 *  exact strings the filing quotes, so a transform anywhere in the path shows up as a diff. */
const UI_TAG = 'mobile-app/ui';
const UI_TEXT = 'We strive for the best UI/UX/DX/AX ever possible';

let db: Surreal;

/** A topic write describes its tag: a new tag without a description is refused
 *  (`new-tag-description.test.ts`), and these tests are about the index, not that refusal. */
async function step(payload: Record<string, unknown>): Promise<{ code: number; out: string }> {
  if (payload.text !== undefined && typeof payload.tag === 'string')
    payload = { ...payload, tagDescriptions: { [payload.tag.trim()]: `rules for ${payload.tag.trim()}` } };
  const lines: string[] = [];
  const log = vi.spyOn(console, 'log').mockImplementation((...args: unknown[]) => {
    lines.push(args.map(a => String(a)).join(' '));
  });
  const code = await runStep(db, JSON.stringify(payload), ArgvKind.requests);
  log.mockRestore();
  return { code, out: lines.join('\n') };
}

/** The `[t......]` handle the page prints beside an entry — the only way to address one. */
function handleOf(out: string, text: string): string {
  const line = out.split('\n').find(l => l.includes(text) && /\[t[a-z0-9]{6}\]/.test(l));
  const handle = line?.match(/\[(t[a-z0-9]{6})\]/)?.[1];
  if (!handle) throw new Error(`no entry handle printed for "${text}" in:\n${out}`);
  return handle;
}

beforeEach(async () => {
  ({ db } = await createMemDb());
});

describe('AC1 — context is authored and read back under a tag, independent of any task', () => {
  it('returns the authored text byte-identical, with no task in the database at all', async () => {
    const [before] = await db.query<[unknown[]]>('SELECT * FROM task');
    expect(before).toEqual([]);

    const write = await step({ page: 'topic', tag: UI_TAG, text: UI_TEXT, rule: 'Follow it.' });
    expect(write.code).toBe(0);

    const read = await step({ page: 'topic', tag: UI_TAG });
    expect(read.code).toBe(0);
    expect(read.out).toContain(UI_TEXT);
    // Not merely "contains": the whole text sits on one line, unclamped and unwrapped.
    const entryLine = read.out.split('\n').find(l => l.includes('[t'));
    expect(entryLine?.replace(/^\s*\[t[a-z0-9]{6}\]\s/, '')).toBe(`${UI_TEXT}  · tags: ${UI_TAG}`);

    const [after] = await db.query<[unknown[]]>('SELECT * FROM task');
    expect(after).toEqual([]);
  });

  it('keeps a multi-line entry verbatim — every line, in order, untouched', async () => {
    const rule = "Two rules:\n  · never guess the user's intent\n  · say `why`, not just what";
    await step({ page: 'topic', tag: 'tracker/prose', text: rule, rule: 'Follow it.' });
    const titles = await step({ page: 'topic', tag: 'tracker/prose' });
    const handle = handleOf(titles.out, 'Two rules:');
    const { out } = await step({ page: 'topic', tag: 'tracker/prose', topicIds: [handle] });
    for (const line of rule.split('\n')) expect(out).toContain(line);
    expect(out).toContain(rule);
  });

  it('outlives the task that prompted it — deleting every task leaves the index intact', async () => {
    const task = await insertTask(
      db,
      { title: 'style the settings screen', summary: 'settings screen', verify: 'it looks right' },
      { embedding: ZERO_EMBEDDING },
    );
    await step({ page: 'topic', tag: UI_TAG, text: UI_TEXT, rule: 'Follow it.' });
    await db.query('DELETE $id', { id: task.id });

    const { out } = await step({ page: 'topic', tag: UI_TAG });
    expect(out).toContain(UI_TEXT);
  });

  it('files under a tag spelled exactly as tasks spell it — no re-casing, no re-punctuation', async () => {
    await step({ page: 'topic', tag: '  Mobile-App/UI  ', text: UI_TEXT, rule: 'Follow it.' });
    const entries = await listAllTopicEntries(db);
    // Trimmed (the shell and the author both add whitespace), never otherwise rewritten: the key
    // has to match `TaskRecord.tags`, which retag/capture/triage store verbatim.
    expect(entries.map(e => e.tags)).toEqual([["Mobile-App/UI"]]);
  });
});

describe('AC2 — the index enumerates itself', () => {
  it('lists every tag that has context, with how much each carries', async () => {
    await step({ page: 'topic', tag: UI_TAG, text: UI_TEXT, rule: 'Follow it.' });
    await step({ page: 'topic', tag: UI_TAG, text: 'Touch targets are at least 44px.', rule: 'Follow it.' });
    await step({ page: 'topic', tag: 'tracker/prose', text: 'Every word earns its place.', rule: 'Follow it.' });

    const { code, out } = await step({ page: 'topic' });
    expect(code).toBe(0);
    expect(out).toContain(UI_TAG);
    expect(out).toContain('2 entries');
    expect(out).toContain('tracker/prose');
    expect(out).toContain('1 entry');
  });

  it('says the index is empty rather than printing nothing', async () => {
    const { code, out } = await step({ page: 'topic' });
    expect(code).toBe(0);
    expect(out).toContain('index is empty');
  });

  it('says so when a named tag has nothing filed under it', async () => {
    const { code, out } = await step({ page: 'topic', tag: 'nobody/wrote-this' });
    expect(code).toBe(0);
    expect(out).toContain('nothing is filed under "nobody/wrote-this"');
  });
});

describe('AC3 — a wrong entry is removable by its handle', () => {
  it('previews without writing, then removes only the named entry on confirm', async () => {
    await step({ page: 'topic', tag: UI_TAG, text: UI_TEXT, rule: 'Follow it.' });
    const wrong = 'Ship it ugly, nobody looks at settings.';
    const written = await step({ page: 'topic', tag: UI_TAG, text: wrong, rule: 'Follow it.' });
    const handle = handleOf(await readTag(UI_TAG), wrong);
    expect(written.code).toBe(0);

    const preview = await step({ page: 'topic', topicId: handle, clear: true });
    expect(preview.code).toBe(0);
    expect(preview.out).toContain('Nothing was written');
    expect(await readTag(UI_TAG)).toContain(wrong);

    const removed = await step({ page: 'topic', topicId: handle, clear: true, confirm: true });
    expect(removed.code).toBe(0);
    const after = await readTag(UI_TAG);
    expect(after).not.toContain(wrong);
    // The other entry under the same tag is untouched — nothing cascades.
    expect(after).toContain(UI_TEXT);
  });

  it('refuses an unknown handle by name instead of silently doing nothing', async () => {
    const { code, out } = await step({ page: 'topic', topicId: 'tzzzzzz', clear: true });
    expect(code).toBe(1);
    expect(out).toContain('no topic entry "tzzzzzz" found');
  });

  it('refuses "clear" with no handle rather than clearing a whole tag by accident', async () => {
    await step({ page: 'topic', tag: UI_TAG, text: UI_TEXT, rule: 'Follow it.' });
    const { code, out } = await step({ page: 'topic', clear: true });
    expect(code).toBe(1);
    expect(out).toContain('no entry named');
    expect(await readTag(UI_TAG)).toContain(UI_TEXT);
  });
});

describe('writing appends — it never overwrites and never doubles', () => {
  it('keeps both entries when a second rule is filed under the same tag', async () => {
    await step({ page: 'topic', tag: UI_TAG, text: UI_TEXT, rule: 'Follow it.' });
    const second = 'Prefer a real empty state over a spinner.';
    await step({ page: 'topic', tag: UI_TAG, text: second, rule: 'Follow it.' });

    const out = await readTag(UI_TAG);
    expect(out).toContain(UI_TEXT);
    expect(out).toContain(second);
    // Authoring order, so a reader is told the rules in the order they were decided.
    expect(out.indexOf(UI_TEXT)).toBeLessThan(out.indexOf(second));
  });

  it('writes nothing twice when the identical text is re-sent (a retrying agent)', async () => {
    await step({ page: 'topic', tag: UI_TAG, text: UI_TEXT, rule: 'Follow it.' });
    const again = await step({ page: 'topic', tag: UI_TAG, text: UI_TEXT, rule: 'Follow it.' });
    expect(again.out).toContain('already filed');
    expect(await listAllTopicEntries(db)).toHaveLength(1);
  });

  it('refuses a twin of an existing tag, filing nothing, and names the tag to reuse', async () => {
    await step({ page: 'topic', tag: 'test', text: 'Run the suite before completing.', rule: 'Follow it.' });
    const twin = await step({ page: 'topic', tag: 'tdd', text: 'Name each spec after its AC.', rule: 'Follow it.' });
    expect(twin.code).not.toBe(0);
    expect(twin.out).toContain('the same subject as the existing tag "test"');
    expect(await listAllTopicEntries(db)).toHaveLength(1);
  });
});

describe('the page is reachable the way every other page is', () => {
  it('has its own help topic', async () => {
    const { code, out } = await step({ help: 'topic' });
    expect(code).toBe(0);
    expect(out).toContain('Help: topic');
    expect(out).toContain('Per-tag');
  });

  it('is listed in the page index a fresh worker is briefed with', async () => {
    const { out } = await step({ help: 'all' });
    expect(out).toMatch(/^\s+topic\s+\S/m);
  });

  it('refuses a field it does not read, naming the page that does', async () => {
    const { code, out } = await step({ page: 'topic', tag: UI_TAG, note: 'wrong page' });
    expect(code).toBe(1);
    expect(out).toContain('the "topic" page does not accept "note"');
    expect(out).toContain('"topic" accepts: tag, text, rule, topicId, clear, confirm');
    // Refused at the door, so the tag it names is untouched.
    expect(await listAllTopicEntries(db)).toHaveLength(0);
  });
});

async function readTag(tag: string): Promise<string> {
  return (await step({ page: 'topic', tag })).out;
}

describe('two-step lookup — a tag read lists titles, a follow-up loads the chosen entries', () => {
  const TAG = 'tracker/prose';
  const FIRST = 'Plain words only\nNo jargon a newcomer would have to look up.';
  const SECOND = 'Evidence names the command\nSay what was run, not that it passed.';
  const THIRD = 'One idea per sentence';

  async function fileThree(): Promise<Record<string, string>> {
    for (const text of [FIRST, SECOND, THIRD]) await step({ page: 'topic', tag: TAG, text, rule: 'Follow it.' });
    const { out } = await step({ page: 'topic', tag: TAG });
    return {
      first: handleOf(out, 'Plain words only'),
      second: handleOf(out, 'Evidence names the command'),
      third: handleOf(out, 'One idea per sentence'),
    };
  }

  it('prints one title line per entry with its id, not the body', async () => {
    await fileThree();
    const { code, out } = await step({ page: 'topic', tag: TAG });
    expect(code).toBe(0);
    const entryLines = out.split('\n').filter(l => /^\s*\[t[a-z0-9]{6}\] /.test(l));
    expect(entryLines.map(l => l.replace(/^\s*\[t[a-z0-9]{6}\] /, ''))).toEqual([
      `Plain words only  · tags: ${TAG}`,
      `Evidence names the command  · tags: ${TAG}`,
      `One idea per sentence  · tags: ${TAG}`,
    ]);
    expect(out).not.toContain('No jargon a newcomer');
    expect(out).not.toContain('Say what was run');
  });

  it('loads only the chosen entries, in full and verbatim', async () => {
    const ids = await fileThree();
    const { code, out } = await step({ page: 'topic', tag: TAG, topicIds: [ids.second] });
    expect(code).toBe(0);
    expect(out).toContain(`[${ids.second}] (tags: ${TAG})\n${SECOND}`);
    expect(out).not.toContain('Plain words only');
    expect(out).not.toContain('One idea per sentence');
  });

  it('refuses an id that is unknown or filed under another tag, loading nothing', async () => {
    const ids = await fileThree();
    await step({ page: 'topic', tag: 'other/subject', text: 'Elsewhere', rule: 'Follow it.' });
    const other = handleOf((await step({ page: 'topic', tag: 'other/subject' })).out, 'Elsewhere');

    const unknown = await step({ page: 'topic', tag: TAG, topicIds: [ids.first, 'tzzzzzz'] });
    expect(unknown.code).toBe(1);
    expect(unknown.out).toContain('"tzzzzzz"');
    expect(unknown.out).not.toContain('No jargon a newcomer');

    const foreign = await step({ page: 'topic', tag: TAG, topicIds: [other] });
    expect(foreign.code).toBe(1);
    expect(foreign.out).toContain(`not filed under "${TAG}"`);
  });
});
