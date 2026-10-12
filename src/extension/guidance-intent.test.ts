import type { Surreal } from 'surrealdb';
import { mkdirSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ArgvKind } from '../tracker/argv.ts';
import { createMemDb } from '../tracker/db/engine.ts';
import { captureGuidance, listUnprocessedMessages } from '../tracker/db/messages.ts';
import { addTopicEntry } from '../tracker/db/topics.ts';
import { runStep } from '../tracker/step.ts';
import { shortId } from '../tracker/db/schema.ts';
import {
  addGuidanceRule,
  editGuidance,
  readGuidanceEntries,
  regenerateGuidanceFrom,
  removeGuidancePayload,
  renameGuidanceTag,
} from './guidance-intent.ts';

/**
 * THE GUIDANCE TAB AGAINST THE TRACKER: what the tab lists is the topic index, a removal goes
 * through the REAL `topic` page, and guidance the user writes lands in the triage queue flagged as
 * guidance — triage, not the user, splits it into entries.
 */

const ROOT = mkdtempSync(join(tmpdir(), 'harness-guidance-intent-'));
mkdirSync(join(ROOT, '.guide'), { recursive: true });

let db: Surreal;
beforeEach(async () => {
  process.env.GUIDE_PROJECT_ROOT = ROOT;
  ({ db } = await createMemDb(`guidance_${Date.now()}_${Math.random().toString(36).slice(2)}`));
});
afterEach(async () => {
  await db.close();
});

async function run(raw: string): Promise<number> {
  const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
  try {
    return await runStep(db, raw, ArgvKind.requests);
  } finally {
    log.mockRestore();
  }
}

describe('the guidance index', () => {
  it('lists every entry with its short id, tag and full text', async () => {
    await addTopicEntry(db, { tags: ['mobile-app/ui'], text: 'Best UI\nAlways.' });
    expect(await readGuidanceEntries(db)).toEqual([
      { id: expect.stringMatching(/^t[0-9a-z]{6}$/), tags: ['mobile-app/ui'], text: 'Best UI\nAlways.' },
    ]);
  });

  it('removes exactly the entry named', async () => {
    const { entry: keep } = await addTopicEntry(db, { tags: ['test'], text: 'Keep\nthis' });
    const { entry: drop } = await addTopicEntry(db, { tags: ['test'], text: 'Drop\nthis' });
    expect(await run(removeGuidancePayload(String(drop.id.id)))).toBe(0);
    expect((await readGuidanceEntries(db)).map(e => e.id)).toEqual([String(keep.id.id)]);
  });
});

describe('guidance the user writes', () => {
  it('is queued for triage as a guidance message, and files nothing by itself', async () => {
    const message = await captureGuidance(db, 'all testing is black-box only');
    expect(message.guidance).toBe(true);
    expect((await listUnprocessedMessages(db)).map(m => m.text)).toEqual(['all testing is black-box only']);
    expect(await readGuidanceEntries(db)).toEqual([]);
  });
});

describe('guidance split from one message', () => {
  it('carries the message words on each entry, and regenerates from adjusted words', async () => {
    const message = await captureGuidance(db, 'tests are black-box; buttons are labelled');
    await addTopicEntry(db, { tags: ['test'], text: 'Tests are black-box\nOnly observable behaviour.', source: message.id });
    await addTopicEntry(db, { tags: ['a11y'], text: 'Buttons are labelled\nEvery one.', source: message.id });
    const source = { id: shortId(message.id), text: 'tests are black-box; buttons are labelled' };
    expect((await readGuidanceEntries(db)).map(e => e.source)).toEqual([source, source]);

    await regenerateGuidanceFrom(db, shortId(message.id), 'tests are black-box');
    expect(await readGuidanceEntries(db)).toEqual([]);
    expect((await listUnprocessedMessages(db)).map(m => m.text)).toContain('tests are black-box');
  });

  it('throws the refusal of a direct edit, for the tab to show', async () => {
    const { entry } = await addTopicEntry(db, { tags: ['test'], text: 'Tests are black-box\nOnly observable behaviour.' });
    await expect(editGuidance(db, shortId(entry.id), ['tdd'], entry.text, 'Test only behaviour.')).rejects.toThrow(
      'Not saved: "tdd" is the same subject as the existing tag "test" — reuse it.',
    );
  });
});

describe('a tag the user manages from the tab', () => {
  it('renames every entry under it, keeping their other tags', async () => {
    await addTopicEntry(db, { tags: ['phone-ui', 'a11y'], text: 'Labelled buttons\nEvery one.' });
    await addTopicEntry(db, { tags: ['phone-ui'], text: 'Thumb reach\nPrimary controls sit low.' });
    await renameGuidanceTag(db, 'phone-ui', 'mobile-ui');
    expect((await readGuidanceEntries(db)).map(e => e.tags)).toEqual([['mobile-ui', 'a11y'], ['mobile-ui']]);
  });

  it('merges into an existing tag, and refuses a name triage would refuse or a built-in tag', async () => {
    await addTopicEntry(db, { tags: ['test'], text: 'Black-box\nOnly.' });
    await addTopicEntry(db, { tags: ['testing'], text: 'Fast\nUnder a second.' });
    await expect(renameGuidanceTag(db, 'testing', 'Tests!')).rejects.toThrow('Not renamed: "Tests!" is not a valid new tag');
    await expect(renameGuidanceTag(db, 'all-work', 'everything')).rejects.toThrow('Not renamed: "all-work" is built in.');
    await renameGuidanceTag(db, 'testing', 'test');
    expect((await readGuidanceEntries(db)).map(e => e.tags)).toEqual([['test'], ['test']]);
  });

  it('files a rule straight under it, no triage, a title alone being a whole rule, and refuses an empty one', async () => {
    await addTopicEntry(db, { tags: ['phone-app/ui'], text: 'Thumb reach\nPrimary controls sit low.' });
    await addGuidanceRule(db, 'phone-app/ui', 'Dark mode first\nEvery screen is designed dark.', 'Design every screen dark.');
    await addGuidanceRule(db, 'phone-app/ui', 'Title only', 'Do the title.');
    expect((await readGuidanceEntries(db)).map(e => [e.tags, e.text, e.rule])).toEqual([
      [['phone-app/ui'], 'Thumb reach\nPrimary controls sit low.', undefined],
      [['phone-app/ui'], 'Dark mode first\nEvery screen is designed dark.', 'Design every screen dark.'],
      [['phone-app/ui'], 'Title only', 'Do the title.'],
    ]);
    expect(await listUnprocessedMessages(db)).toEqual([]);
    await expect(addGuidanceRule(db, 'phone-app/ui', ' ', 'x')).rejects.toThrow('Not added: the rule text is empty.');
    await expect(addGuidanceRule(db, 'phone-app/ui', 'No brief', ' ')).rejects.toThrow('Not added: no "rule" given');
  });
});
