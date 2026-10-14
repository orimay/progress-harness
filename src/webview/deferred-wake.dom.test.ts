// @vitest-environment happy-dom
import type { Surreal } from 'surrealdb';
import { cleanup, fireEvent, render, screen } from '@testing-library/vue';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { BoardTask } from '../shared/protocol.ts';
import { ArgvKind } from '../tracker/argv.ts';
import { createMemDb } from '../tracker/db/engine.ts';
import { insertTask, nextLeaf } from '../tracker/db/tasks.ts';
import { shortId } from '../tracker/display.ts';
import { runStep } from '../tracker/step.ts';

vi.stubGlobal('acquireVsCodeApi', () => ({ postMessage: () => {} }));
const { default: TaskRow } = await import('./components/TaskRow.vue');

/**
 * USER REPORT (msg pcww9u62vrxxuplok68u): "we need a way to trigger deferred task". A deferred row
 * carries a Wake control; the host sends it as the `defer` page's `"clear":true`, after which the
 * router serves the task.
 */

const task = (deferred?: BoardTask['deferred']): BoardTask => ({
  id: 'd3f3rr3dtask0000000',
  ask: 'Waits',
  state: 'open',
  ...(deferred ? { deferred } : {}),
});

afterEach(cleanup);

describe('the Wake control on a task row', () => {
  it('sends wakeTask for a deferred row', async () => {
    const send = vi.fn();
    const until = new Date(Date.now() + 86_400_000).toISOString();
    render(TaskRow, { props: { task: task({ until, reason: 'x' }), send } });
    await fireEvent.click(screen.getByRole('button', { name: /^Wake deferred task now/ }));
    expect(send).toHaveBeenCalledWith({ type: 'wakeTask', taskId: 'd3f3rr3dtask0000000' });
  });

  it('is absent on a row that is not deferred', () => {
    render(TaskRow, { props: { task: task(), send: () => {} } });
    expect(screen.queryByRole('button', { name: /^Wake deferred task now/ })).toBeNull();
  });
});

describe('the page the host sends for it', () => {
  let db: Surreal;
  beforeEach(async () => {
    ({ db } = await createMemDb(`deferred_wake_${Date.now()}_${Math.random().toString(36).slice(2)}`));
    vi.spyOn(console, 'log').mockImplementation(() => {});
  });
  afterEach(async () => {
    vi.restoreAllMocks();
    await db.close();
  });

  it('puts the deferred task back where the router serves it', async () => {
    const t = await insertTask(db, { title: 'Waits', summary: 'Waits' }, { embedding: new Array<number>(384).fill(0) });
    const id = shortId(t.id);
    const until = new Date(Date.now() + 86_400_000).toISOString();
    await runStep(db, JSON.stringify({ page: 'defer', task: id, until, reason: 'x', next: 'n' }), ArgvKind.requests);
    expect(await nextLeaf(db)).toBeNull();
    const code = await runStep(
      db,
      JSON.stringify({ page: 'defer', task: id, clear: true, reason: 'woken by the user' }),
      ArgvKind.requests,
    );
    expect(code).toBe(0);
    expect((await nextLeaf(db))?.id.toString()).toBe(t.id.toString());
  });
});
