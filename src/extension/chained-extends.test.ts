import { type ChildProcess, spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Surreal } from 'surrealdb';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { TaskRecord } from '../tracker/db/schema.ts';
import { ArgvKind } from '../tracker/argv.ts';
import { createMemDb } from '../tracker/db/engine.ts';
import { insertTask } from '../tracker/db/tasks.ts';
import { runStep } from '../tracker/step.ts';
import { SHELLS_FILE } from './run-descendants.ts';
import { claimWorker, stopWorkersAfterCommand } from './worker-registry.ts';

/**
 * A WORKER FILES EVERY FINDING OF A PASS IN ONE BASH COMMAND, one `guide step -` extend per
 * finding. The first extend hands the task back, and the lane used to SIGTERM the worker the moment
 * the row left `in_progress` — killing the very command that was still filing the rest. MEASURED
 * (task 6tawn6yjr94qru61xxti): 12 restarts in 10h followed an extend, 2.7% of paid spend re-filing
 * the lost ones. The stop now waits for the tool command in flight to exit, then signals once.
 */

const ZERO_EMBEDDING = new Array<number>(384).fill(0);
const ROOT = mkdtempSync(join(tmpdir(), 'harness-chained-extends-root-'));

let db: Surreal;
let dir: string;
let file: string;
let shell: ChildProcess | undefined;

beforeEach(async () => {
  process.env.GUIDE_PROJECT_ROOT = ROOT;
  // A task worker's extend hands its task back to the pool (`handBackToPool`, step.ts).
  process.env.HARNESS_WORKER = 'task';
  ({ db } = await createMemDb());
  dir = mkdtempSync(join(tmpdir(), 'ph-chained-'));
  file = join(dir, 'workers.json');
});
afterEach(async () => {
  shell?.kill('SIGKILL');
  shell = undefined;
  vi.useRealTimers();
  delete process.env.HARNESS_WORKER;
  await db.close();
  rmSync(dir, { recursive: true, force: true });
  vi.restoreAllMocks();
});

async function step(payload: unknown): Promise<number> {
  vi.spyOn(console, 'log').mockImplementation(() => undefined);
  const code = await runStep(db, JSON.stringify(payload), ArgvKind.requests);
  vi.mocked(console.log).mockRestore();
  return code;
}

async function children(parent: TaskRecord): Promise<string[]> {
  const [rows] = await db.query<[{ title: string }[]]>(
    'SELECT title FROM task WHERE parent = $id ORDER BY title',
    { id: parent.id },
  );
  return rows.map(r => r.title);
}

async function state(task: TaskRecord): Promise<string> {
  const [rows] = await db.query<[{ state: string }[]]>('SELECT state FROM $id', { id: task.id });
  return rows[0]?.state ?? 'gone';
}

/** A worker on `task`, mid-way through a Bash call: the call's shell is live and recorded in its
 *  run dir exactly as the shell wrapper records it. */
async function workerInCommand(task: TaskRecord, ms: number, role = 'task'): Promise<number> {
  const runDir = join(dir, 'run');
  rmSync(runDir, { recursive: true, force: true });
  mkdirSync(runDir);
  shell = spawn('sh', ['-c', `sleep ${ms / 1000}`], { stdio: 'ignore' });
  const pid = shell.pid!;
  writeFileSync(join(runDir, SHELLS_FILE), `${pid} ${Math.floor(Date.now() / 1000)}\n`);
  await claimWorker(
    { pid: 9191, role, command: 'claude', subject: String(task.id), runDir },
    file,
  );
  return pid;
}

const exited = (child: ChildProcess) =>
  child.exitCode !== null || child.signalCode !== null;

describe('a worker chaining extends in one Bash command', () => {
  it('gets every extend filed, and is stopped once after the command exits', async () => {
    const task = await insertTask(db, { title: 'audit', summary: 'audit' }, { embedding: ZERO_EMBEDDING });
    await db.query('UPDATE $id SET state = "in_progress"', { id: task.id });
    await workerInCommand(task, 600);
    const kills: { pid: number; commandDone: boolean }[] = [];
    const probe = {
      file,
      alive: (pid: number) => pid === 9191,
      commandOf: () => 'claude -p',
      terminate: (pid: number) => (kills.push({ pid, commandDone: exited(shell!) }), true),
    };

    // First extend of the chain lands: the row leaves in_progress and the lane asks for the stop.
    expect(await step({ page: 'extend', task: String(task.id), ask: 'finding A', verify: 'A is fixed' })).toBe(0);
    expect(await state(task)).not.toBe('in_progress');
    const stopping = stopWorkersAfterCommand(String(task.id), 'task', probe);

    // The rest of the same command still runs: nothing has been signalled yet.
    expect(await step({ page: 'extend', task: String(task.id), ask: 'finding B', verify: 'B is fixed' })).toBe(0);
    expect(kills).toEqual([]);

    await stopping;
    expect(await children(task)).toEqual(['finding A', 'finding B']);
    expect(kills).toEqual([{ pid: 9191, commandDone: true }]);
  });

  it('stops at once when no tool command is running', async () => {
    const task = await insertTask(db, { title: 'idle', summary: 'idle' }, { embedding: ZERO_EMBEDDING });
    const pid = await workerInCommand(task, 0);
    await new Promise<void>(resolve => (exited(shell!) ? resolve() : shell!.once('exit', () => resolve())));
    expect(pid).toBeGreaterThan(0);
    const kills: number[] = [];
    // Frozen clock: any wait on the command never ends, so the test times out instead of passing.
    // A wall-clock bound here failed under full-suite load.
    vi.useFakeTimers({ toFake: ['setTimeout', 'Date'] });
    await stopWorkersAfterCommand(String(task.id), 'task', {
      file,
      alive: p => p === 9191,
      commandOf: () => 'claude -p',
      terminate: p => (kills.push(p), true),
    });
    expect(kills).toEqual([9191]);
  });

  it('gives up waiting on a command that outlives the grace, and still stops once', async () => {
    const task = await insertTask(db, { title: 'stuck', summary: 'stuck' }, { embedding: ZERO_EMBEDDING });
    await workerInCommand(task, 30_000);
    const kills: number[] = [];
    await stopWorkersAfterCommand(String(task.id), 'task', {
      file,
      alive: p => p === 9191,
      commandOf: () => 'claude -p',
      terminate: p => (kills.push(p), true),
      graceMs: 300,
    });
    expect(kills).toEqual([9191]);
    expect(exited(shell!)).toBe(false);
  });

  it('does not wait on a shell of a worker in another lane', async () => {
    const task = await insertTask(db, { title: 'other', summary: 'other' }, { embedding: ZERO_EMBEDDING });
    await workerInCommand(task, 30_000);
    const kills: number[] = [];
    vi.useFakeTimers({ toFake: ['setTimeout', 'Date'] });
    await stopWorkersAfterCommand(String(task.id), 'validate', {
      file,
      alive: p => p === 9191,
      commandOf: () => 'claude -p',
      terminate: p => (kills.push(p), true),
    });
    expect(kills).toEqual([]);
  });
});

/**
 * Audit 2026-10-25: 59 of 70 passing validator verdicts came back `Exit code 137`. The row turns
 * `done` while the validator's `guide step` complete is still exiting, and the validate lane
 * signalled at once, so the shell was killed under a verdict that had landed.
 */
describe('a validator whose verdict just landed', () => {
  it('is stopped once, only after its command exits', async () => {
    const task = await insertTask(db, { title: 'verdict', summary: 'verdict' }, { embedding: ZERO_EMBEDDING });
    await workerInCommand(task, 600, 'validate');
    const kills: { pid: number; commandDone: boolean }[] = [];
    await stopWorkersAfterCommand(String(task.id), 'validate', {
      file,
      alive: p => p === 9191,
      commandOf: () => 'claude -p',
      terminate: p => (kills.push({ pid: p, commandDone: exited(shell!) }), true),
    });
    expect(kills).toEqual([{ pid: 9191, commandDone: true }]);
  });

  it('is stopped by the validate lane through the wait, never at once', () => {
    const host = readFileSync(join(import.meta.dirname, 'index.ts'), 'utf8');
    expect(host).toContain("void stopWorkersAfterCommand(taskId, 'validate');");
    expect(host).not.toContain("void stopWorkersFor(taskId, 'validate');");
  });
});
