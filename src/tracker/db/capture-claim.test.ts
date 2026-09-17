import type { Surreal } from 'surrealdb';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createMemDb } from './engine.ts';
import {
  claimMessageForTriage,
  countTriagingMessages,
  countUnprocessedMessages,
  findMessageByShortId,
  insertMessage,
  listRecentMessages,
} from './messages.ts';
import { captureSweptPrompts, planSweep } from './transcript.ts';

/**
 * ONE UTTERANCE, ONE ROW — and one lane per message (task zue2m4q4zqqbqj2h6gyf).
 *
 * Measured 2026-09-15 on the live tracker: transcript entry 89b26c54 ("why do you go for gpg?")
 * became message rows nm2qa11a20f7bz2lbpbj and 1w4yd1i7k6fdai49f7c0 sixteen seconds apart, both
 * were triaged, and the second pass copied criteria 1 and 2 onto task l4v3ngx5jx13ugcqc163 as
 * criteria 3 and 4. A full-history scan of the same store found 57 such adjacent pairs.
 *
 * TESTS-ENCODE-THE-BUG guard: the re-ask case below is the control. The claim is keyed on the
 * transcript ENTRY and never on the text, because the tracker counts a repeat as a deliberate
 * re-ask that is owed its own triage pass — a text-equality dedupe would pass the first case here
 * while swallowing work the user asked for twice on purpose.
 */

let db: Surreal;
let tempRoot: string;

beforeEach(async () => {
  ({ db } = await createMemDb());
  tempRoot = mkdtempSync(join(tmpdir(), 'harness-capture-claim-'));
});

afterEach(() => {
  rmSync(tempRoot, { recursive: true, force: true });
});

/** A mid-turn interjection line — the one transcript shape `UserPromptSubmit` never fires for. */
function interjection(uuid: string, text: string): string {
  return JSON.stringify({
    type: 'attachment',
    uuid,
    attachment: {
      type: 'queued_command',
      commandMode: 'prompt',
      prompt: [{ type: 'text', text }],
    },
  });
}

function writeTranscript(...lines: string[]): string {
  const path = join(tempRoot, 'session.jsonl');
  writeFileSync(path, lines.join('\n') + '\n');
  return path;
}

/** Timestamps resolve to milliseconds; a spec that needs "strictly later" has to leave one. */
function clockTick(): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, 2));
}

describe('captureSweptPrompts — the per-entry claim', () => {
  it('captures one transcript entry ONCE even when two lanes sweep it concurrently', async () => {
    const path = writeTranscript(interjection('q1', 'why do you go for gpg?'));
    // BOTH plans taken before either capture: the window the swept SET cannot close, because it is
    // read here and written back only after the inserts.
    const [planA, planB] = [await planSweep(db, path), await planSweep(db, path)];
    expect(planA.prompts.map(p => p.uuid)).toEqual(['q1']);
    expect(planB.prompts.map(p => p.uuid)).toEqual(['q1']);

    const [fromA, fromB] = await Promise.all([
      captureSweptPrompts(db, path, planA),
      captureSweptPrompts(db, path, planB),
    ]);

    expect((await listRecentMessages(db, 10)).map(m => m.text)).toEqual(['why do you go for gpg?']);
    // Exactly one lane announces it, so the hooks' "a fresh interjection arrived" signal fires once.
    expect(fromA.length + fromB.length).toBe(1);
  });

  it('keeps a genuine re-ask: same words in a later entry write a second row', async () => {
    const first = writeTranscript(interjection('q1', 'ping the server'));
    await captureSweptPrompts(db, first, await planSweep(db, first));

    const again = writeTranscript(
      interjection('q1', 'ping the server'),
      JSON.stringify({
        type: 'assistant',
        uuid: 'c1',
        message: { role: 'assistant', content: [] },
      }),
      JSON.stringify({
        type: 'user',
        uuid: 'u1',
        message: { role: 'user', content: [{ type: 'tool_result', content: 'STEP {...}' }] },
      }),
      interjection('q2', 'ping the server'),
    );
    await captureSweptPrompts(db, again, await planSweep(db, again));

    expect((await listRecentMessages(db, 10)).map(m => m.text)).toEqual([
      'ping the server',
      'ping the server',
    ]);
    // Both are owed a triage pass — the repeat is work, not noise.
    expect(await countUnprocessedMessages(db)).toBe(2);
  });
});

describe('claimMessageForTriage', () => {
  it('hands one message to exactly ONE of two lanes asking at the same time', async () => {
    const msg = await insertMessage(db, 'who gets me?');

    const [a, b] = await Promise.all([
      claimMessageForTriage(db, msg.id, 'lane-a'),
      claimMessageForTriage(db, msg.id, 'lane-b'),
    ]);

    expect([a.held, b.held].filter(Boolean).length).toBe(1);
    // The loser is told who holds it, so its refusal can say something actionable.
    const loser = a.held ? b : a;
    expect(loser.holder).toBe(a.held ? 'lane-a' : 'lane-b');
    expect(loser.since).toBeDefined();
  });

  it('is re-entrant for the holder — a lane renders its own message many times per run', async () => {
    const msg = await insertMessage(db, 'mine');
    expect((await claimMessageForTriage(db, msg.id, 'lane-a')).held).toBe(true);

    expect((await claimMessageForTriage(db, msg.id, 'lane-a')).held).toBe(true);
    expect((await claimMessageForTriage(db, msg.id, 'lane-b')).held).toBe(false);
  });

  it('lapses after the lease, so a dead lane cannot hold the queue forever', async () => {
    const msg = await insertMessage(db, 'held by a run that died');
    await claimMessageForTriage(db, msg.id, 'lane-a');

    // A zero lease is "anything stamped before NOW is stale" — the same arithmetic 15 minutes
    // later. The tick is load-bearing: a claim taken inside the same millisecond is not strictly
    // older than the cutoff, and the takeover would fail for a reason unrelated to the lease.
    await clockTick();
    const taken = await claimMessageForTriage(db, msg.id, 'lane-b', 0);

    expect(taken.held).toBe(true);
    expect((await findMessageByShortId(db, msg.id.toString()))?.triage_lane).toBe('lane-b');
  });

  it('keeps counting as a checkout — the claim IS the triage lane in-progress record', async () => {
    const msg = await insertMessage(db, 'triage me');
    await claimMessageForTriage(db, msg.id, 'lane-a');

    expect(await countTriagingMessages(db)).toBe(1);
  });
});
