import type { Surreal } from 'surrealdb';
import { mkdirSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ArgvKind } from '../tracker/argv.ts';
import { CLI } from '../tracker/cli-env.ts';
import { readBoard } from '../tracker/db/board-read.ts';
import { createMemDb } from '../tracker/db/engine.ts';
import {
  claimMessageForTriage,
  inboxState,
  insertMessage,
  listUnprocessedMessages,
  parkFinding,
} from '../tracker/db/messages.ts';
import { shortId } from '../tracker/db/schema.ts';
import { runStep } from '../tracker/step.ts';
import { type InboxIntent, inboxActivity, inboxPayload } from './inbox-intent.ts';

/**
 * THE TASKS VIEW'S MESSAGE CONTROLS, END TO END ON THE TRACKER SIDE: each intent is turned into the
 * payload the host hands `runGuide`, run through the REAL `inbox` page against an in-memory
 * tracker, and read back through `readBoard` — the read the Tasks view is painted from.
 */

const ROOT = mkdtempSync(join(tmpdir(), 'harness-inbox-intent-'));
mkdirSync(join(ROOT, '.guide'), { recursive: true });

let db: Surreal;
beforeEach(async () => {
  process.env.GUIDE_PROJECT_ROOT = ROOT;
  ({ db } = await createMemDb(`inbox_${Date.now()}_${Math.random().toString(36).slice(2)}`));
});
afterEach(async () => {
  await db.close();
});

async function send(intent: InboxIntent): Promise<{ code: number; out: string }> {
  const out: string[] = [];
  const log = vi.spyOn(console, 'log').mockImplementation((...args: unknown[]) => {
    out.push(args.map(a => String(a)).join(' '));
  });
  // The host sends these as the user (index.ts `runGuide` with `caller: 'user'`).
  CLI.caller = 'user';
  try {
    return { code: await runStep(db, inboxPayload(intent), ArgvKind.requests), out: out.join('\n') };
  } finally {
    CLI.caller = 'agent';
    log.mockRestore();
  }
}

async function row(id: string) {
  const board = await readBoard(db);
  const found = board.inbox.find(m => shortId(m.id) === id);
  return found && { text: found.text, author: found.author, state: inboxState(found) };
}

describe('the Tasks view, through the inbox page', () => {
  it('the board read carries the user message and the Claude finding, both waiting', async () => {
    const user = await insertMessage(db, 'add a dark mode');
    const finding = await parkFinding(db, 'foo.ts throws on empty input', 'bug');
    const board = await readBoard(db);
    expect(board.inbox.map(m => [shortId(m.id), m.author, inboxState(m)])).toEqual([
      [shortId(user.id), 'user', 'waiting'],
      [shortId(finding.id), 'agent', 'waiting'],
    ]);
  });

  it('a waiting message is edited', async () => {
    const id = shortId((await insertMessage(db, 'add a dark mode')).id);
    const { code } = await send({ type: 'editMessage', messageId: id, text: 'add a light mode too' });
    expect(code).toBe(0);
    expect(await row(id)).toEqual({ text: 'add a light mode too', author: 'user', state: 'waiting' });
  });

  it('a message triage holds reads triaging, and one edit lands and queues it again', async () => {
    const m = await insertMessage(db, 'add a dark mode');
    const id = shortId(m.id);
    expect((await claimMessageForTriage(db, m.id, 'lane-a')).held).toBe(true);
    expect((await row(id))?.state).toBe('triaging');

    const { out } = await send({ type: 'editMessage', messageId: id, text: 'changed' });
    expect(out).not.toContain('Take it over first');
    expect((await row(id))?.text).toBe('changed');
    expect((await row(id))?.state).toBe('waiting');
  });

  it('take over unblocks the edit and keeps triage off it; release gives it back', async () => {
    const m = await insertMessage(db, 'add a dark mode');
    const id = shortId(m.id);
    await claimMessageForTriage(db, m.id, 'lane-a');

    await send({ type: 'takeOverMessage', messageId: id });
    expect((await row(id))?.state).toBe('held');
    expect(await listUnprocessedMessages(db)).toEqual([]);
    const reclaim = await claimMessageForTriage(db, m.id, 'lane-a');
    expect(reclaim).toEqual({ held: false, byUser: true });

    await send({ type: 'editMessage', messageId: id, text: 'add a light mode too' });
    expect(await row(id)).toEqual({ text: 'add a light mode too', author: 'user', state: 'held' });

    await send({ type: 'releaseMessage', messageId: id });
    expect((await row(id))?.state).toBe('waiting');
    expect((await listUnprocessedMessages(db)).map(r => shortId(r.id))).toEqual([id]);
  });

  it('save-and-send-back edits a taken-over message and releases it in one write', async () => {
    const m = await insertMessage(db, 'add a dark mode');
    const id = shortId(m.id);
    await send({ type: 'takeOverMessage', messageId: id });
    await send({ type: 'editMessage', messageId: id, text: 'dark mode only', release: true });
    expect(await row(id)).toEqual({ text: 'dark mode only', author: 'user', state: 'waiting' });
    expect((await listUnprocessedMessages(db)).map(r => shortId(r.id))).toEqual([id]);
  });

  it('delete removes a waiting message through the confirmed inbox page', async () => {
    const id = shortId((await insertMessage(db, 'add a dark mode')).id);
    const intent: InboxIntent = { type: 'deleteMessage', messageId: id };
    expect(JSON.parse(inboxPayload(intent))).toEqual({
      page: 'inbox',
      delete: id,
      confirm: true,
      fromUser: true,
    });
    const { code, out } = await send(intent);
    expect(code).toBe(0);
    expect(out).toContain(`✓ deleted msg:${id}`);
    expect(await row(id)).toBeUndefined();
    expect(inboxActivity(intent)).toBe(`you deleted message msg:${id}`);
  });

  it('one delete removes a message triage holds', async () => {
    const m = await insertMessage(db, 'add a dark mode');
    const id = shortId(m.id);
    await claimMessageForTriage(db, m.id, 'lane-a');
    const { out } = await send({ type: 'deleteMessage', messageId: id });
    expect(out).toContain(`✓ deleted msg:${id}`);
    expect(await row(id)).toBeUndefined();
  });
});
