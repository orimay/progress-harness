import type { Surreal } from 'surrealdb';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { Profile, RoleBinding, WorkerRole } from '../shared/protocol.ts';
import { createMemDb } from '../tracker/db/engine.ts';
import { insertTask, updateTaskFields } from '../tracker/db/tasks.ts';
import { workerCommand } from './agent-runtime.ts';
import { resolveAssignments } from './assignments.ts';
import { createTaskSupervisor, TaskSpawn } from './task-supervisor.ts';

/**
 * SWITCHING THE MODEL WHILE WORKERS RUN — what the Board's next-worker control promises, asserted
 * where the promise is actually kept: at spawn time.
 *
 * A worker is a subprocess with its model on its command line (`claude -p --model <M> --effort
 * <L>`), so there are only two possible semantics and the honest one is the one these cases pin:
 * the change reaches the NEXT worker, and the worker already running is left strictly alone — not
 * killed, not restarted, not re-pointed at the new model. Nothing in the spawn path is given a
 * handle on a running worker, and these cases fail if that ever stops being true: the running
 * worker's recorded argv must still be the one it started with when it finishes, while the next
 * worker's argv must carry the new model.
 *
 * The real functions are used, not re-implementations: `resolveAssignments` (what the host calls
 * inside every lane's spawn callback) and `workerCommand` (the exact argv `planWorker` spawns).
 */

const NO_EMBED = { embedding: Array.from({ length: 384 }, () => 0) };
const ALL_ROLES: WorkerRole[] = ['triage', 'task', 'validate'];

function settle(ms = 40): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms));
}

async function until(cond: () => boolean, ms = 5_000): Promise<void> {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    if (cond()) return;
    await settle(25);
  }
}

const PROFILE: Profile = { name: 'default', backend: 'claude', models: [] };

/** One spawned worker, as the test can see it: the argv it was started with and whether anything
 *  ever cut it short. Nothing outside the worker itself is handed a way to set `killed`. */
interface SpawnedWorker {
  argv: string[];
  killed: boolean;
  finished: boolean;
}

let db: Surreal;

beforeEach(async () => {
  ({ db } = await createMemDb(`harness-model-switch_${Date.now()}`));
});

afterEach(async () => {
  await db.close();
});

/**
 * The host's own spawn path, minus the subprocess: read the settings AS THEY ARE NOW
 * (`resolveAssignments`, exactly as `buildHarnessContext` does per spawn) and build the real
 * command line for it. `roles` is mutable so a test can change the binding mid-run the way
 * `setRoleBinding` does.
 */
function laneSpawner(roles: RoleBinding[], gate?: Promise<void>) {
  const workers: SpawnedWorker[] = [];
  const spawn = async (task: { id: unknown }): Promise<TaskSpawn> => {
    const assignments = resolveAssignments({
      profiles: [PROFILE],
      roles,
      activeProfile: 'default',
      allRoles: ALL_ROLES,
      defaultModel: 'claude-sonnet-4-5',
    });
    const asg = assignments.task;
    if (!asg) return TaskSpawn.skipped;
    const { cmd, args } = workerCommand({
      role: 'task',
      model: asg.model,
      profile: asg.profile,
      effort: asg.effort,
      brief: 'brief',
      guideCliBin: '/tmp/guide-cli.cjs',
      nodeBin: process.execPath,
      projectRoot: '/tmp',
      idleMs: 1_000,
    });
    const worker: SpawnedWorker = { argv: [cmd, ...args], killed: false, finished: false };
    workers.push(worker);
    if (workers.length === 1 && gate) await gate;
    else await settle(20);
    await updateTaskFields(db, task.id as never, { state: 'done' }, NO_EMBED);
    worker.finished = true;
    return TaskSpawn.worked;
  };
  return { spawn, workers };
}

describe('model + effort changed while a worker runs', () => {
  it('starts the NEXT worker on the model picked mid-run, carrying it on the command line', async () => {
    await insertTask(db, { title: 'the task being worked now', summary: 'running' }, NO_EMBED);
    const roles: RoleBinding[] = [{ role: 'task', profile: 'default', model: 'claude-sonnet-4-5' }];
    let release: () => void = () => undefined;
    const gate = new Promise<void>(resolve => {
      release = resolve;
    });
    const lane = laneSpawner(roles, gate);

    const sup = createTaskSupervisor({
      connect: () => Promise.resolve(db),
      spawn: lane.spawn,
    });
    sup.start();
    await until(() => lane.workers.length === 1);
    expect(lane.workers[0].argv).toContain('claude-sonnet-4-5');

    // The user switches model AND effort on the Board while that worker is mid-run: exactly the
    // write `setRoleBinding` performs.
    roles[0] = { role: 'task', profile: 'default', model: 'claude-opus-5', effort: 'max' };
    // A second task is waiting, so the lane has somewhere to apply the new choice.
    await insertTask(db, { title: 'the task after it', summary: 'next' }, NO_EMBED);
    await settle(150);

    // Still one worker: changing the setting spawns nothing by itself.
    expect(lane.workers).toHaveLength(1);
    expect(lane.workers[0].finished).toBe(false);

    release();
    await until(() => lane.workers.length === 2, 8_000);

    // Sliced to the model-bearing head: a worker also carries `--settings` disabling this
    // machine's plugins (see `worker-plugins.test.ts`), which says nothing about the model.
    const next = lane.workers[1].argv.slice(0, 12);
    // argv[0] is the resolved `claude` — an absolute path wherever one is on disk.
    expect(next[0].endsWith('claude')).toBe(true);
    expect(next.slice(1)).toEqual([
      '-p',
      '--model',
      'claude-opus-5',
      '--effort',
      'max',
      '--dangerously-skip-permissions',
      '--output-format',
      'text',
      '--max-turns',
      '200',
      '--exclude-dynamic-system-prompt-sections',
    ]);
    await sup.stop();
  });

  it('never kills or retargets the worker already running — it finishes on its original model', async () => {
    await insertTask(db, { title: 'worker already running on this', summary: 'running' }, NO_EMBED);
    const roles: RoleBinding[] = [
      { role: 'task', profile: 'default', model: 'claude-sonnet-4-5', effort: 'low' },
    ];
    let release: () => void = () => undefined;
    const gate = new Promise<void>(resolve => {
      release = resolve;
    });
    const lane = laneSpawner(roles, gate);

    const sup = createTaskSupervisor({
      connect: () => Promise.resolve(db),
      spawn: lane.spawn,
    });
    sup.start();
    await until(() => lane.workers.length === 1);
    const startedWith = [...lane.workers[0].argv];
    expect(startedWith).toContain('claude-sonnet-4-5');
    expect(startedWith).toContain('low');

    // Change the binding to something quite different, twice, while that worker runs.
    roles[0] = { role: 'task', profile: 'default', model: 'claude-opus-5', effort: 'max' };
    await settle(120);
    roles[0] = { role: 'task', profile: 'default', model: 'claude-haiku-4-5' };
    await settle(120);

    // NOT killed, NOT restarted, NOT retargeted: same single worker, same argv it started with.
    expect(lane.workers).toHaveLength(1);
    expect(lane.workers[0].killed).toBe(false);
    expect(lane.workers[0].finished).toBe(false);
    expect(lane.workers[0].argv).toEqual(startedWith);

    // ...and it still gets to complete its task.
    release();
    await until(() => lane.workers[0].finished);
    expect(lane.workers[0].finished).toBe(true);
    expect(lane.workers[0].killed).toBe(false);
    expect(lane.workers[0].argv).toEqual(startedWith);

    await sup.stop();
  });

  it('resolves the model at spawn time, so the level a model does not offer is never inherited', () => {
    // `resolveAssignments` is what every spawn reads; a binding change is visible to the very next
    // call and to nothing else.
    const roles: RoleBinding[] = [{ role: 'task', profile: 'default', model: 'claude-sonnet-4-5' }];
    const read = () =>
      resolveAssignments({
        profiles: [PROFILE],
        roles,
        activeProfile: 'default',
        allRoles: ALL_ROLES,
        defaultModel: 'claude-sonnet-4-5',
      }).task;

    expect(read()?.model).toBe('claude-sonnet-4-5');
    expect(read()?.effort).toBeUndefined();
    roles[0] = { role: 'task', profile: 'default', model: 'claude-opus-5', effort: 'xhigh' };
    expect(read()?.model).toBe('claude-opus-5');
    expect(read()?.effort).toBe('xhigh');
    // No effort in the binding = no `--effort` on the command line at all (the CLI's own default).
    roles[0] = { role: 'task', profile: 'default', model: 'claude-opus-5' };
    const asg = read();
    const { args } = workerCommand({
      role: 'task',
      model: asg?.model ?? '',
      profile: PROFILE,
      effort: asg?.effort,
      brief: '',
      guideCliBin: '/tmp/guide-cli.cjs',
      nodeBin: process.execPath,
      projectRoot: '/tmp',
      idleMs: 1_000,
    });
    expect(args).not.toContain('--effort');
  });
});
