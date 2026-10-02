import type { Surreal } from 'surrealdb';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { TaskRecord } from './db/schema.ts';
import { ArgvKind } from './argv.ts';
import { CLI, type Caller } from './cli-env.ts';
import { createMemDb } from './db/engine.ts';
import { insertTask } from './db/tasks.ts';
import { shortId } from './display.ts';
import { noteHandle, taskNotes } from './dx-notes.ts';
import { runStep } from './step.ts';

/**
 * WHO WROTE A NOTE, WHICH NOTE GOVERNS, AND WHAT A READER IS SHOWN.
 *
 * USER RULING, 2026-09-28: the notes stay an append-only log, a newer note outranks an older one,
 * a retired note leaves the task context and stays reachable only for deep inspection, and a
 * contradiction is settled without the user when it can be. Measured on djlehjju7wyvhe0whb3i: four
 * supervisor handoffs piled up on one task, none said who wrote it, and a worker read all of them
 * at equal weight, one of them wrong.
 */

const ZERO_EMBEDDING = new Array<number>(384).fill(0);
const ROOT = mkdtempSync(join(tmpdir(), 'harness-note-authority-root-'));

async function seedTask(db: Surreal): Promise<TaskRecord> {
  return insertTask(
    db,
    { title: 'a task with notes', summary: 'notes task', verify: 'the suite is green' },
    { embedding: ZERO_EMBEDDING },
  );
}

async function notesOf(db: Surreal, task: TaskRecord): Promise<string> {
  const [rows] = await db.query<[TaskRecord[]]>('SELECT dx_notes FROM $id', { id: task.id });
  return rows?.[0]?.dx_notes ?? '';
}

async function step(
  db: Surreal,
  caller: Caller,
  payload: unknown,
): Promise<{ code: number; out: string }> {
  const out: string[] = [];
  const log = vi.spyOn(console, 'log').mockImplementation((...args: unknown[]) => {
    out.push(args.map(a => String(a)).join(' '));
  });
  const prev = CLI.caller;
  CLI.caller = caller;
  try {
    const code = await runStep(db, JSON.stringify(payload), ArgvKind.requests);
    return { code, out: out.join('\n') };
  } finally {
    CLI.caller = prev;
    log.mockRestore();
  }
}

describe('notes carry their author, and the reader is told which one governs', () => {
  let db: Surreal;

  beforeEach(async () => {
    process.env.GUIDE_PROJECT_ROOT = ROOT;
    ({ db } = await createMemDb());
  });

  afterEach(async () => {
    await db.close();
    vi.restoreAllMocks();
  });

  it('stamps a note with who wrote it and when, and keeps the handle on the text alone', async () => {
    const task = await seedTask(db);
    const sid = shortId(task.id);
    const res = await step(db, 'supervisor', { page: 'enrich', task: sid, note: 'look at the parser' });
    expect(res.code).toBe(0);
    const [note] = taskNotes(await notesOf(db, task));
    expect(note?.author).toBe('supervisor');
    expect(note?.at).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}Z$/);
    expect(note?.text).toBe('look at the parser');
    expect(note?.id).toBe(noteHandle('look at the parser'));
    expect(res.out).toContain(noteHandle('look at the parser'));
  });

  it('still collapses a verbatim retry, though the stamp differs', async () => {
    const task = await seedTask(db);
    const sid = shortId(task.id);
    await step(db, 'agent', { page: 'enrich', task: sid, note: 'the flag is read twice' });
    const again = await step(db, 'agent', { page: 'enrich', task: sid, note: 'the flag is read twice' });
    expect(again.out).toContain('already carries this note');
    expect(taskNotes(await notesOf(db, task))).toHaveLength(1);
  });

  it('shows the author beside each note and one precedence line above them', async () => {
    const task = await seedTask(db);
    const sid = shortId(task.id);
    await step(db, 'agent', { page: 'enrich', task: sid, note: 'first finding' });
    await step(db, 'user', { page: 'enrich', task: sid, note: 'use the new API' });
    const show = await step(db, 'agent', { page: 'show', task: sid });
    expect(show.out).toMatch(/\[dx[0-9a-f]{6}\] agent \d{4}-\d{2}-\d{2}T\d{2}:\d{2}Z: first finding/);
    expect(show.out).toMatch(/\[dx[0-9a-f]{6}\] USER \d{4}-\d{2}-\d{2}T\d{2}:\d{2}Z: use the new API/);
    expect(show.out).toContain('newer outranks older');
    expect(show.out).toContain('USER note outranks');
  });

  it('hides a retired note behind one line, and prints it only when asked', async () => {
    const task = await seedTask(db);
    const sid = shortId(task.id);
    await step(db, 'agent', { page: 'enrich', task: sid, note: 'the bug is one line' });
    await step(db, 'agent', {
      page: 'supersede-note',
      task: sid,
      note: noteHandle('the bug is one line'),
      to: 'the bug spans the lane store and the webview',
    });
    const show = await step(db, 'agent', { page: 'show', task: sid });
    expect(show.out).not.toContain('the bug is one line');
    expect(show.out).toContain('the bug spans the lane store and the webview');
    expect(show.out).toContain('1 retired note hidden');
    const deep = await step(db, 'agent', { page: 'show', task: sid, retiredNotes: true });
    expect(deep.out).toContain('the bug is one line');
    expect(deep.out).toContain('RETIRED');
  });

  it('keeps one live supervisor handoff: a new one retires the one before it', async () => {
    const task = await seedTask(db);
    const sid = shortId(task.id);
    await step(db, 'agent', { page: 'enrich', task: sid, note: 'a worker finding' });
    await step(db, 'supervisor', { page: 'enrich', task: sid, note: 'handoff one' });
    const second = await step(db, 'supervisor', { page: 'enrich', task: sid, note: 'handoff two' });
    expect(second.code).toBe(0);
    const notes = taskNotes(await notesOf(db, task));
    const one = notes.find(n => n.text === 'handoff one');
    const two = notes.find(n => n.text === 'handoff two');
    expect(one?.supersededBy).toBe(two?.id);
    expect(one?.author).toBe('supervisor');
    expect(two?.supersededBy).toBeUndefined();
    expect(notes.find(n => n.text === 'a worker finding')?.supersededBy).toBeUndefined();
  });
});

describe('a note repeated over many releases stays one note', () => {
  let db: Surreal;

  beforeEach(async () => {
    process.env.GUIDE_PROJECT_ROOT = ROOT;
    ({ db } = await createMemDb());
  });

  afterEach(async () => {
    await db.close();
    vi.restoreAllMocks();
  });

  // The shape of the pile-up on aaajausn95c0kcauaa2e: one conclusion, re-worded on every release,
  // with a run counter that changes each time.
  const how = ['via Grep', 'via Grep/Glob', 'myself just now', 'independently, via direct grep'];
  const release = (i: number) =>
    `Do not touch src/tracker/mcp-main.ts, agent-runtime.ts, harness.ts, or vite.ext.config.ts again. ` +
    `I re-verified criteria 1-4 ${how[i % how.length]}, across ${i} prior runs: no 'mcp-config' or ` +
    `'OPENCODE_CONFIG_CONTENT' in src/extension/agent-runtime.ts, no 'mcp__guide__step' in ` +
    `src/extension/harness.ts, and src/tracker/mcp-main.ts does not exist. The revert is finished.`;

  for (const caller of ['supervisor', 'agent'] as const) {
    it(`keeps the log bounded when the ${caller} re-words the same note on 60 releases`, async () => {
      const task = await seedTask(db);
      const sid = shortId(task.id);
      await step(db, 'agent', { page: 'enrich', task: sid, note: 'a worker finding about the parser' });
      let collapsed = 0;
      for (let i = 1; i <= 60; i++) {
        const res = await step(db, caller, { page: 'enrich', task: sid, note: release(i) });
        expect(res.code).toBe(0);
        if (res.out.includes('near-identical note')) collapsed++;
      }
      const notes = taskNotes(await notesOf(db, task));
      // Each of the four wordings may land once, the first time it is new; nothing after that.
      expect(collapsed).toBeGreaterThanOrEqual(60 - how.length);
      expect(notes.length).toBeLessThanOrEqual(1 + how.length);
      expect(notes.filter(n => !n.supersededBy).length).toBeLessThanOrEqual(1 + how.length);
    });
  }

  it('keeps a repeat that carries a new measurement', async () => {
    const task = await seedTask(db);
    const sid = shortId(task.id);
    await step(db, 'agent', { page: 'enrich', task: sid, note: `${release(1)} Tests 30 passed.` });
    await step(db, 'agent', { page: 'enrich', task: sid, note: `${release(2)} Tests 31 passed.` });
    expect(taskNotes(await notesOf(db, task))).toHaveLength(2);
  });

  it('keeps a note that says something new, and the user\'s repeat', async () => {
    const task = await seedTask(db);
    const sid = shortId(task.id);
    await step(db, 'agent', { page: 'enrich', task: sid, note: release(1) });
    await step(db, 'agent', {
      page: 'enrich',
      task: sid,
      note: 'The window was never reloaded, so the installed bundle still attaches the MCP server to every worker it spawns.',
    });
    await step(db, 'user', { page: 'enrich', task: sid, note: release(2), fromUser: true });
    expect(taskNotes(await notesOf(db, task))).toHaveLength(3);
  });
});
