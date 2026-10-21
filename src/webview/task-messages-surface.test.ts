import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  MESSAGE_TRIAGED_TITLE,
  MESSAGE_UNPROCESSED_TITLE,
  messageContextTitle,
  messageHandleTitle,
  messageSaidAtTitle,
  TASK_MESSAGES_TITLE,
} from './useBoard.ts';

/**
 * THE SENTENCE THE TASK WAS MADE OUT OF IS ON THE TASK CARD.
 *
 * USER REPORT, 2026-09-21: "task view doesn't show all the relevant things — context added,
 * attachments, message that caused it, questions and answers". This file is the message half.
 *
 * A task's `ask`, `summary`, `verify` and criteria are all an AGENT's restatement of something a
 * person said. The tracker has always kept the original (`task.messages`) and has always printed it
 * at the top of a worker's brief (`linkedMessages` in `tracker/display.ts`) — the board printed
 * only the restatement, so the one thing that can tell a faithful restatement from a drifted one
 * was readable nowhere but a terminal.
 *
 * The Vue component is not mounted here (see vitest.config.ts: the webview is proven in a real
 * browser against `dist/web/preview.html`). What this pins is every seam the sentence has to cross
 * to reach the screen, and the two rules that keep the board and a terminal from disagreeing about
 * one message: the text travels WHOLE, and each message says its OWN lifecycle state in words.
 */

const root = resolve(import.meta.dirname, '../..');
const read = (rel: string): string => readFileSync(resolve(root, rel), 'utf8');

/** A tooltip has to be a sentence that explains, not a restatement of the label. */
const explains = (label: string, title: string) => {
  expect(title.trim().length, `"${label}" has an empty explanation`).toBeGreaterThan(24);
  expect(title.trim().toLowerCase()).not.toBe(label.trim().toLowerCase());
};

describe('the snapshot carries what was said', () => {
  const protocol = read('src/shared/protocol.ts');

  it('names the message, its words, when it was said and whether triage is done with it', () => {
    expect(protocol).toContain('export interface BoardTaskMessage');
    for (const field of [
      'id: string;',
      'text: string;',
      'createdAt?: string;',
      'triaged: boolean;',
    ])
      expect(protocol).toContain(field);
    expect(protocol).toMatch(/messages\?: BoardTaskMessage\[\];/);
  });

  it('counts the shared context rather than carrying it', () => {
    // IDE selections and images captured alongside the words can run long, and this snapshot is
    // re-sent on every tracker change. `guide chain` prints the entries themselves.
    const shape = /export interface BoardTaskMessage \{[\s\S]*?\n\}/.exec(protocol)?.[0] ?? '';
    expect(shape).toMatch(/contextCount\?: number;/);
    expect(shape).not.toMatch(/context\?: [A-Za-z]+\[\]/);
  });
});

describe('the host reads them with the rest of the board', () => {
  const boardRead = read('src/tracker/db/board-read.ts');

  it('reads the text on the round trip the attachment walk already made', () => {
    // `$messages` was already resolved for the attachment refs and threw the text away. Widening
    // that one SELECT costs no second query and no second transaction — every card on the board
    // still sees ONE instant.
    expect(boardRead).toContain(
      'LET $messages = (SELECT id, attachments, author, text, context, created_at, processed_at FROM $msgRefs);',
    );
  });

  it('folds them per task over rows already read, not once per card', () => {
    expect(boardRead).toMatch(/import \{[^}]*\bfoldTaskMessages\b[^}]*\} from '\.\/messages\.ts';/);
    expect(boardRead).toContain('messages: foldTaskMessages(rows.live, rows.messages),');
  });

  it('treats a missing message row set as an unread board', () => {
    const rowSets = /const ROW_SETS = \[[\s\S]*?\] as const;/.exec(boardRead)?.[0] ?? '';
    expect(rowSets).toContain("'messages'");
  });

  it('projects them onto the task, absent rather than empty', () => {
    const guide = read('src/extension/guide.ts');
    expect(guide).toContain('messages: messagesOf(t, board.messages),');
    // Absent, never `[]`: a task filed by an agent from no message must paint no heading at all.
    const fn = /function messagesOf\([\s\S]*?\n\}/.exec(guide)?.[0] ?? '';
    expect(fn).toContain('if (rows.length === 0) return undefined;');
  });

  it('sends the words WHOLE — a clipped ask is what somebody acts on the wrong half of', () => {
    const fn = /function messagesOf\([\s\S]*?\n\}/.exec(read('src/extension/guide.ts'))?.[0] ?? '';
    expect(fn).toContain('text: row.text,');
    expect(fn).not.toMatch(/\.slice\(|substring\(|truncate/);
  });

  it('reports triage state as the stamp’s PRESENCE, so the card never prints a second "when"', () => {
    const fn = /function messagesOf\([\s\S]*?\n\}/.exec(read('src/extension/guide.ts'))?.[0] ?? '';
    expect(fn).toContain('triaged: !!row.processed_at,');
  });
});

describe('the fold matches what a terminal prints', () => {
  const messages = read('src/tracker/db/messages.ts');

  it('is oldest-first and deduped, the same set and order as getMessagesForTask', () => {
    const fn = /export function foldTaskMessages\([\s\S]*?\n\}/.exec(messages)?.[0] ?? '';
    expect(fn).toContain('created_at');
    expect(fn).toContain('seen.has(key)');
    // A task with no messages is ABSENT from the map — that is what lets the card paint no heading.
    expect(fn).toContain('if (rows.length > 0) found.set(task.id.toString(), rows);');
  });
});

describe('the task card paints them', () => {
  const row = read('src/webview/components/TaskRow.vue');

  it('gives the messages their own counted section', () => {
    expect(row).toContain('v-if="props.task.messages?.length"');
    expect(row).toContain(':label="messagesLabel"');
    expect(row).toContain(':title="TASK_MESSAGES_TITLE"');
  });

  it('renders the body as markdown — it is the user’s own prose', () => {
    // Through `FollowUpMessage`, which renders any message that is not a follow-up as markdown.
    expect(row).toContain(':text="m.text"');
    expect(read('src/webview/components/FollowUpMessage.vue')).toContain('renderMarkdown(text)');
  });

  it('folds a long message instead of clipping it, on the card’s own threshold', () => {
    // Folded, never cut: the whole point of this block is that the ask can be read in full.
    expect(row).toContain('v-if="isLongMessage(m.text) && !parseNoteFollowUp(m.text)"');
    expect(row).toContain("proseLabel('What was said', m.text)");
    expect(row).not.toMatch(/line-clamp-\d[^"]*"\s*\n?\s*v-html="renderMarkdown\(m\.text\)/);
  });

  it('shows the handle a tracker command takes, and when it was said', () => {
    expect(row).toContain('`msg:${m.id}`');
    expect(row).toContain('messageHandleTitle(m.id)');
    expect(row).toContain('createdAtLabel(m.createdAt)');
  });

  it('says BOTH lifecycle states out loud, never leaving one to be inferred', () => {
    // Linking IS triage in the usual case, but AC-first triage links with `markProcessed: false`
    // and leaves the message at the head of the queue — so a card that prints nothing over an
    // untriaged message tells the reader it is settled when more work may yet come out of it.
    expect(row).toContain('already triaged — context only');
    expect(row).toContain('still unprocessed');
    expect(row).toContain('MESSAGE_TRIAGED_TITLE');
    expect(row).toContain('MESSAGE_UNPROCESSED_TITLE');
  });

  it('reports the shared context it is not showing', () => {
    expect(row).toContain('v-if="m.contextCount"');
    expect(row).toContain('messageContextTitle(m.contextCount)');
  });

  it('explains every label it paints', () => {
    explains('Originating messages', TASK_MESSAGES_TITLE);
    explains('msg:u8d03e4z4wbbsw89cwwf', messageHandleTitle('u8d03e4z4wbbsw89cwwf'));
    explains('already triaged — context only', MESSAGE_TRIAGED_TITLE);
    explains('still unprocessed', MESSAGE_UNPROCESSED_TITLE);
    explains('2 shared context', messageContextTitle(2));
    explains('Sep 12', messageSaidAtTitle('2026-09-12T09:12:00.000Z'));
    // The context tooltip has to name where the entries ARE, or the count is a dead end.
    expect(messageContextTitle(2)).toContain('guide chain');
    expect(messageContextTitle(1)).toContain('1 piece ');
  });

  it('counts in words a human reads, singular when there is one', () => {
    const fn = /const messagesLabel = computed\([\s\S]*?\n  \}\);/.exec(row)?.[0] ?? '';
    expect(fn).toContain("Originating message${count === 1 ? '' : 's'}");
  });
});

describe('the preview fixture', () => {
  const fixture = read('src/webview/preview/snapshot.js');

  it('carries one triaged message and one still unprocessed, so the browser run has both', () => {
    expect(fixture).toContain('messages: [');
    expect(fixture).toContain('triaged: true');
    expect(fixture).toContain('triaged: false');
  });

  it('carries one past the fold threshold, so the disclosure path is exercised too', () => {
    // Measured, not assumed: the block is written as concatenated string literals, so its SOURCE
    // length says nothing about the message. An earlier fixture here read as long and rendered
    // inline — the <details> never painted and nothing said so.
    const block = /messages: \[[\s\S]*?\n {12}\],/.exec(fixture)?.[0] ?? '';
    const first = block.slice(0, block.indexOf("id: 'r5ke"));
    const text = first.slice(first.indexOf('text:'));
    const length = [...text.matchAll(/'((?:[^'\\]|\\.)*)'/g)].reduce((n, m) => n + m[1].length, 0);
    // LONG_PROSE in TaskRow.vue. Read from the component so the two cannot drift apart.
    const threshold = Number(
      /const LONG_PROSE = (\d+);/.exec(read('src/webview/components/TaskRow.vue'))?.[1],
    );
    expect(threshold).toBeGreaterThan(0);
    expect(length).toBeGreaterThan(threshold);
    expect(block).toContain('contextCount:');
  });
});
