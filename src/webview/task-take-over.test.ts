import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { controlKey, controlKeyFor } from './in-flight';
import { optimisticFor } from './optimistic';

/**
 * THE USER CAN PUT A MORE URGENT TASK AHEAD OF THE RUNNING ONE (task iwuoll3s2nzzf5hpoofn): "there
 * must be a way for another task to take over what's currently running". Before this only a worker
 * could call `interrupt`, on itself.
 */
const row = readFileSync(resolve(import.meta.dirname, './components/TaskRow.vue'), 'utf8');
const host = readFileSync(resolve(import.meta.dirname, '../extension/index.ts'), 'utf8');

describe('the Work now control on a task row', () => {
  it('sends the task id, and is offered only on an open row', () => {
    expect(row).toContain("props.send({ type: 'takeOverTask', taskId: props.task.id })");
    expect(row).toContain('v-if="rawState === \'open\'"');
  });

  it('says it is working while the host has not answered', () => {
    expect(row).toContain(':aria-busy="takeOverBusy"');
  });
});

describe('the host turns that press into an interrupt', () => {
  const body = host.slice(host.indexOf('async function takeOverTask'));

  it('asks first, then marks the claim as the lane’s own, then runs the page', () => {
    expect(host).toContain("case 'takeOverTask':");
    const ask = body.indexOf('confirmTaskAction(');
    const gate = body.indexOf('if (!confirmed) return;');
    const claim = body.indexOf('s.taskSupervisor?.claimed(taskId)');
    const write = body.indexOf("runGuide(['step', JSON.stringify({ page, task: taskId })]");
    expect(ask).toBeGreaterThan(-1);
    expect(gate).toBeGreaterThan(ask);
    expect(claim).toBeGreaterThan(gate);
    expect(write).toBeGreaterThan(claim);
  });

  it('interrupts the running task, and starts this one when nothing runs', () => {
    expect(body).toContain("const page = running ? 'interrupt' : 'start';");
  });

  it('repaints the board after the switch', () => {
    expect(host).toContain('takeOverTask(msg.taskId).then(queueSnapshotPush)');
  });
});

describe('the press and the write agree on which control is busy', () => {
  it('keys the in-flight write on the task', () => {
    expect(controlKeyFor({ type: 'takeOverTask', taskId: 't1' })).toBe(
      controlKey('takeOverTask', 't1'),
    );
  });

  it('paints nothing optimistically — the user may say no', () => {
    expect(optimisticFor({ type: 'takeOverTask', taskId: 't1' })).toBeUndefined();
  });
});
