import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { controlKey, controlKeyFor } from './in-flight';
import { optimisticFor } from './optimistic';

/**
 * THE USER CAN THROW A TASK AWAY.
 *
 * USER RULING, 2026-09-21 (task ldc6lx9zrguiyvkbdo3i). Asked whether the capture door should keep
 * auto-skipping a word-for-word repeat, the answer refused the guessing and named the control that
 * was missing instead: "if you inserted same log twice, your fault. better just make it so that we
 * can discard a task". Before this the board could file a task, move it and add context to it, and
 * a task the user did not want done could only be got rid of by an agent typing a step page.
 */
const row = readFileSync(resolve(import.meta.dirname, './components/TaskRow.vue'), 'utf8');
const host = readFileSync(resolve(import.meta.dirname, '../extension/index.ts'), 'utf8');

describe('the discard control on a task card', () => {
  it('sends the task id and nothing else', () => {
    expect(row).toContain("props.send({ type: 'discardTask', taskId: props.task.id })");
  });

  it('discards a task a worker is holding in one press, and refuses only an archived one', () => {
    expect(row).toContain(':disabled="discardBusy || !!discardBlocked"');
    expect(row).not.toContain('Stop its worker first');
    expect(row).toContain('Already discarded');
  });

  it('says it is working while the host has not answered', () => {
    expect(row).toContain(':aria-busy="discardBusy"');
    expect(row).toContain("discardBusy ? 'Discarding…' : 'Discard'");
  });
});

describe('the host turns that press into an archive', () => {
  it('routes it through the `state` page, the same one an agent uses', () => {
    expect(host).toContain("case 'discardTask':");
    expect(host).toContain("JSON.stringify({ page: 'state', task: taskId, to: 'archive' })");
  });

  it('asks first, modally, and does nothing at all when dismissed', () => {
    // The gate only answers yes to the exact confirm label, and the caller walks away on anything
    // else — a dismissal must not archive and then undo.
    expect(host).toContain('return picked === confirmLabel;');
    expect(host).toContain('if (!confirmed) return;');
    // The confirmation is BEFORE the write: a dismissal must not archive and then undo.
    const ask = host.indexOf("'Discard task',");
    const write = host.indexOf("page: 'state', task: taskId, to: 'archive'");
    expect(ask).toBeGreaterThan(-1);
    expect(write).toBeGreaterThan(ask);
  });

  it('repaints the board once the task is gone from it', () => {
    expect(host).toContain('discardTask(msg.taskId).then(queueSnapshotPush)');
  });
});

describe('the press and the write agree on which control is busy', () => {
  it('keys the in-flight write on the task, so one card going busy leaves the rest live', () => {
    expect(controlKeyFor({ type: 'discardTask', taskId: 't1' })).toBe(
      controlKey('discardTask', 't1'),
    );
    expect(controlKeyFor({ type: 'discardTask', taskId: 't2' })).not.toBe(
      controlKey('discardTask', 't1'),
    );
  });

  it('paints nothing optimistically — the host may still be refused, or the user may say no', () => {
    expect(optimisticFor({ type: 'discardTask', taskId: 't1' })).toBeUndefined();
  });
});
