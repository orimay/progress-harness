import type { Surreal } from 'surrealdb';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createMemDb } from './db/engine.ts';
import { insertMessage } from './db/messages.ts';
import { insertNote } from './db/notes.ts';
import { SettingKey, writeSetting } from './db/settings.ts';
import { insertTask, updateTaskFields } from './db/tasks.ts';
import { BOARD_TABLES, watchTables } from './watch.ts';

/**
 * `watchTables` is what makes the dashboard repaint on its own: the extension host subscribes to
 * the board's tables and pushes a fresh snapshot on every notification. What these cases pin is
 * the property the one-shot snapshot lacked — that a write made by SOMEBODY ELSE on this
 * connection is announced — and specifically that UPDATEs are announced too, since parking and
 * answering a question are UPDATEs on an existing `task` row and a CREATE-only subscription makes
 * the questions badge climb and never fall.
 */

/** Fixed zero vector on the schema's 384 dimensions — keeps these cases off the real embedder. */
const NO_EMBED = { embedding: Array.from({ length: 384 }, () => 0) };

/** Live notifications arrive on the connection's own turn; give them a bounded moment to land. */
async function settle(): Promise<void> {
  await new Promise(resolve => setTimeout(resolve, 300));
}

let db: Surreal;

beforeEach(async () => {
  ({ db } = await createMemDb(`harness-board-watch_${Date.now()}`));
});

afterEach(async () => {
  await db.close();
});

describe('watchTables — the board is pushed, not polled', () => {
  it('announces a task CREATE, a task UPDATE and a message CREATE', async () => {
    const seen: string[] = [];
    const watch = await watchTables(db, BOARD_TABLES, (table, action) => {
      seen.push(`${table}:${action}`);
    });

    const task = await insertTask(db, { title: 'a live task', summary: 'live' }, NO_EMBED);
    await settle();
    expect(seen).toContain('task:CREATE');

    // Parking a question is an UPDATE on the task row — the write behind the questions badge.
    seen.length = 0;
    await updateTaskFields(
      db,
      task.id,
      { questions: [{ id: 'qlive01', ask: 'which one?', verify: 'decided' }] },
      NO_EMBED,
    );
    await settle();
    expect(seen).toContain('task:UPDATE');

    // Answering it is another UPDATE: the badge has to be able to go back DOWN, not only up.
    seen.length = 0;
    await updateTaskFields(
      db,
      task.id,
      { questions: [{ id: 'qlive01', ask: 'which one?', verify: 'decided', answer: 'this one' }] },
      NO_EMBED,
    );
    await settle();
    expect(seen).toContain('task:UPDATE');

    seen.length = 0;
    await insertMessage(db, 'a live message');
    await settle();
    expect(seen).toContain('message:CREATE');

    await watch.kill();
  });

  it('announces a claude_note CREATE — the write behind the notes list', async () => {
    const seen: string[] = [];
    const watch = await watchTables(db, BOARD_TABLES, (table, action) => {
      seen.push(`${table}:${action}`);
    });

    // `listAnsweredUnacknowledgedNotes` reads `claude_note`, and a worker answering a Mechanism B
    // note writes it there (`answerNote` / an insert carrying the answer up front) — NOT to `task`
    // or `message`. Without `claude_note` in BOARD_TABLES the Notes surface would repaint only when
    // some UNRELATED board table happened to write. This pins the coverage that closes that.
    await insertNote(db, { ask: 'a live note', answer: 'answered by a worker elsewhere' });
    await settle();
    expect(seen).toContain('claude_note:CREATE');

    await watch.kill();
  });

  it('announces a setting write — the autoaccept switch and policy on the Findings tab', async () => {
    const seen: string[] = [];
    const watch = await watchTables(db, BOARD_TABLES, (table, action) => {
      seen.push(`${table}:${action}`);
    });

    await writeSetting(db, SettingKey.findingPolicy, 'fix bugs, ignore improvements');
    await settle();
    expect(seen).toContain('setting:CREATE');

    await watch.kill();
  });

  it('stops announcing once killed', async () => {
    const seen: string[] = [];
    const watch = await watchTables(db, BOARD_TABLES, (table, action) => {
      seen.push(`${table}:${action}`);
    });
    await watch.kill();

    await insertTask(db, { title: 'after the kill', summary: 'after' }, NO_EMBED);
    await settle();
    expect(seen).toEqual([]);
  });
});
