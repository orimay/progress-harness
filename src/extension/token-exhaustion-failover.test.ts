// oxlint-disable typescript/require-await -- a stand-in for an async port is `async` because the
// PORT is (`spawn` returns a promise), not because its body has anything to await.
import type { Surreal } from 'surrealdb';
import { chmodSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { LaneStep, Profile } from '../shared/protocol.ts';
import type { TaskRecord } from '../tracker/db/schema.ts';
import { createMemDb } from '../tracker/db/engine.ts';
import { insertMessage, markMessageProcessed } from '../tracker/db/messages.ts';
import { getTask, insertTask, updateTaskFields } from '../tracker/db/tasks.ts';
import { planWorker, type WorkerBrief } from './agent-runtime.ts';
import type { JudgeRunError } from './judge-audit.ts';
import {
  clearAllSessionLimits,
  limitHold,
  limitInLog,
  noteSessionLimit,
  pickFor,
} from './session-limit.ts';
import { judgeRunner } from './supervisor.ts';
import { createTaskSupervisor, TaskSpawn, TaskState } from './task-supervisor.ts';
import { createTriageSupervisor, TriageSpawn } from './triage-supervisor.ts';
import { createValidateSupervisor, ValidateSpawn } from './validate-supervisor.ts';

/**
 * A MODEL THAT RUNS OUT OF TOKENS HANDS OVER AT ONCE; A CHAIN THAT IS ALL OUT STOPS AND COMES BACK.
 *
 * USER MESSAGE, 2026-09-25: "my last fallback model ran out of tokens. This caused all lanes to
 * freeze, spawn supervisor on the same model, that froze too. […] If a model runs out of tokens,
 * the other model should take over right away. And if no other model can take over, the lane must
 * stop right away and resume as soon as any model from the fallback chain wakes up."
 *
 * MEASURED in `.guide/harness.log` the same day: `opencode run --print-logs` writes its provider
 * error to STDERR and then sleeps on the 429's retry-after instead of exiting. Only stdout was read
 * for a cap, and only after the exit, so two workers sat 141 and 155 minutes and two judges each
 * ran into the 420s timeout. The stubs below are that CLI: the cap on stderr, then a long sleep.
 */

/** The error line opencode 1.18.30 printed for a capped model, verbatim from
 *  `~/.local/share/opencode/log/opencode.log` at 2026-09-25T15:58:15Z (see `opencode-reset.ts`). */
const OPENCODE_CAP_LINE =
  'timestamp=2026-09-25T15:58:15.388Z level=ERROR run=08899ae1 message="stream error" providerID=opencode modelID=big-pickle session.id=ses_f26b63f4affeNwEjMwwUr8v27M small=false agent=build mode=primary error.error="AI_APICallError: Rate limit exceeded. Please try again later."';

/** A stub `opencode` on PATH: prints `stderr`, then stays alive for `sleepS` seconds. */
function stubOpencode(stderrLines: string[], sleepS: number): string {
  const dir = mkdtempSync(join(tmpdir(), 'ph-oc-cap-'));
  const stub = join(dir, 'opencode');
  writeFileSync(
    stub,
    [
      '#!/bin/sh',
      'cat > /dev/null &',
      ...stderrLines.map(l => `printf '%s\\n' '${l.replace(/'/g, "'\\''")}' >&2`),
      `sleep ${sleepS}`,
    ].join('\n'),
  );
  chmodSync(stub, 0o755);
  return dir;
}

async function withPath<T>(dir: string, fn: () => Promise<T>): Promise<T> {
  const previous = process.env.PATH;
  process.env.PATH = `${dir}:${previous ?? ''}`;
  try {
    return await fn();
  } finally {
    process.env.PATH = previous;
  }
}

const OC: Profile = { name: 'OC', backend: 'opencode', models: [] };

const briefOf = (over: Partial<WorkerBrief>): WorkerBrief => ({
  role: 'task',
  model: 'opencode/big-pickle',
  profile: OC,
  brief: 'test brief',
  guideCliBin: process.execPath, // must exist: `missingWorkerFiles` refuses to spawn otherwise
  nodeBin: process.execPath,
  projectRoot: process.cwd(),
  idleMs: 600_000,
  ...over,
});

describe('a run whose account runs out is stopped the moment its CLI says so', () => {
  it('ends a worker that printed a cap on stderr and then hung, and hands the cap back', async () => {
    const dir = stubOpencode(['level=INFO message=bootstrapping', OPENCODE_CAP_LINE], 120);
    const out = await withPath(dir, () => planWorker(briefOf({}))());
    // The stub would sleep two minutes; the run is over within the output poll.
    expect(out.durationMs).toBeLessThan(10_000);
    expect(out.limit?.kind).toBe('rate');
    expect(out.limit?.raw).toContain('Rate limit exceeded');
  }, 20_000);

  it('does not read a task that merely talks about rate limits as a cap', async () => {
    // A session title (INFO) quoting the task's words is not the CLI reporting a problem.
    const dir = stubOpencode(
      ['level=INFO message=created title="fix: rate limit exceeded is not detected"'],
      1.5,
    );
    const out = await withPath(dir, () => planWorker(briefOf({}))());
    expect(out.limit).toBeUndefined();
    expect(out.durationMs).toBeGreaterThan(1_400);
  }, 20_000);

  it('reads only the lines a CLI prints as problems', () => {
    expect(limitInLog(OPENCODE_CAP_LINE)?.kind).toBe('rate');
    expect(limitInLog('level=INFO title="429 too many requests"')).toBeUndefined();
    expect(limitInLog('level=DEBUG usage limit reached')).toBeUndefined();
    // A claude CLI's stderr carries no levels: every line of it is read.
    expect(limitInLog('API Error: rate_limit_error')?.kind).toBe('rate');
  });
});

describe('the judge is not left sitting on an exhausted model', () => {
  it('rejects at once, with the cap attached, when its CLI prints one and hangs', async () => {
    const dir = stubOpencode([OPENCODE_CAP_LINE], 120);
    const started = Date.now();
    const err = await withPath(dir, () =>
      judgeRunner(OC, 'opencode/big-pickle', { timeoutMs: 60_000 })('rule on this').then(
        () => undefined,
        (e: unknown) => e as JudgeRunError,
      ),
    );
    expect(Date.now() - started).toBeLessThan(10_000);
    expect(err?.limit?.kind).toBe('rate');
    expect(err?.message).toContain('out of budget');
  }, 20_000);

  it('walks past a held pair, so the judge rules on the next step of the chain', () => {
    const steps: LaneStep[] = [
      { profile: 'OC', model: 'opencode/big-pickle' },
      { profile: 'OC', model: 'opencode/muse-spark' },
    ];
    noteSessionLimit({
      profile: 'OC',
      model: 'opencode/big-pickle',
      limit: limitInLog(OPENCODE_CAP_LINE)!,
    });
    const choice = pickFor({ role: 'validate', steps, profiles: [OC], defaultModel: 'x' });
    expect(choice.assignment?.model).toBe('opencode/muse-spark');
  });

  it('is wired to hold the pair and to walk the chain even when its head is capped', () => {
    const src = readFileSync(join(import.meta.dirname, 'index.ts'), 'utf8');
    const judge = src.slice(src.indexOf('function judgeFor('), src.indexOf('── SESSION CAPS'));
    // The early "return the cap's sentence" that skipped the walk is gone.
    expect(judge).not.toMatch(/limitHold\(asg\.profile\.name\)/);
    // A judge's cap is held like a worker's, so lanes and later rulings skip the pair.
    expect(judge).toMatch(/if \(detail\.limit\) \{\s*holdAccount\(/);
    // A chain out for any reason but a sign-out is not reported as a logged-out judge.
    expect(judge).toMatch(/if \(choice\.why !== 'signedOut'\) \{\s*throw judgeRunError/);
  });
});

/** Fixed zero vector on the schema's 384 dimensions — keeps these cases off the real embedder. */
const NO_EMBED = { embedding: Array.from({ length: 384 }, () => 0) };

const settle = (ms = 60) => new Promise<void>(resolve => setTimeout(resolve, ms));
async function until(cond: () => boolean, ms = 5_000): Promise<void> {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline && !cond()) await settle(25);
}

const CLAUDE: Profile = { name: 'personal', backend: 'claude', models: [] };
const CHAIN: LaneStep[] = [
  { profile: 'personal', model: 'claude-opus-5-5' },
  { profile: 'OC', model: 'opencode/big-pickle' },
];

/**
 * The task lane's spawn as `index.ts` writes it, with the CLI replaced: `runnableFor` is the real
 * `pickFor` over a real chain, and a run on a pair in `exhausts` ends with that pair's cap, which
 * is held and answered `rerouted` when the chain still has a free step (`reportSessionLimit`), or
 * `skipped` when it does not.
 */
function lane(clock: { now: number }, exhausts: Set<string>, finish: (t: TaskRecord) => Promise<void>) {
  const served: { task: string; model: string; at: number }[] = [];
  const pick = () =>
    pickFor({ role: 'task', steps: CHAIN, profiles: [CLAUDE, OC], defaultModel: 'x', now: clock.now });
  return {
    served,
    spawn: async (task: TaskRecord): Promise<TaskSpawn> => {
      const asg = pick().assignment;
      if (!asg) return TaskSpawn.skipped;
      served.push({ task: String(task.id), model: asg.model, at: Date.now() });
      if (exhausts.has(asg.model)) {
        noteSessionLimit({
          profile: asg.profile.name,
          model: asg.model,
          limit: { kind: 'rate', raw: 'Rate limit exceeded', resetsAt: clock.now + 120_000 },
          now: clock.now,
        });
        return pick().assignment ? TaskSpawn.rerouted : TaskSpawn.skipped;
      }
      await finish(task);
      return TaskSpawn.worked;
    },
  };
}

let db: Surreal;
let sup: undefined | { stop: () => Promise<void> };

beforeEach(async () => {
  clearAllSessionLimits();
  ({ db } = await createMemDb(`harness-exhaustion_${Date.now()}`));
});

afterEach(async () => {
  await sup?.stop();
  sup = undefined;
  clearAllSessionLimits();
  await db.close();
});

const done = async (t: TaskRecord) => {
  await updateTaskFields(db, t.id, { state: 'done' }, NO_EMBED);
};

describe('a lane whose model runs out of tokens', () => {
  it('runs the SAME task on the next step of its chain at once, not after the unattended hold', async () => {
    const task = await insertTask(db, { title: 'work on the capped model', summary: 's' }, NO_EMBED);
    const run = lane({ now: Date.now() }, new Set(['claude-opus-5-5']), done);
    const s = createTaskSupervisor({ connect: () => Promise.resolve(db), spawn: run.spawn });
    sup = s;
    s.start();

    await until(() => run.served.length === 2);
    expect(run.served.map(r => r.model)).toEqual(['claude-opus-5-5', 'opencode/big-pickle']);
    expect(run.served[1].task).toBe(String(task.id));
    // Straight round — the 5-minute `UNATTENDED_HOLD_MS` would fail the `until` above outright.
    expect(run.served[1].at - run.served[0].at).toBeLessThan(2_000);
    await settle(200);
    expect((await getTask(db, task.id))?.state).toBe('done');
  });

  it('stops when every step is out, and resumes on the first one that comes back', async () => {
    const task = await insertTask(db, { title: 'the whole chain is out', summary: 's' }, NO_EMBED);
    const clock = { now: Date.now() };
    const exhausts = new Set(['claude-opus-5-5', 'opencode/big-pickle']);
    const run = lane(clock, exhausts, done);
    const s = createTaskSupervisor({ connect: () => Promise.resolve(db), spawn: run.spawn });
    sup = s;
    s.start();

    await until(() => s.state() === TaskState.held);
    // Each step was tried once and each one ran out; nothing is spawned into a held pair.
    expect(run.served.map(r => r.model)).toEqual(['claude-opus-5-5', 'opencode/big-pickle']);
    expect(s.state()).toBe(TaskState.held);
    await settle(300);
    expect(run.served).toHaveLength(2);
    // Stopped, not given up on: the task is untouched and still first in line.
    expect((await getTask(db, task.id))?.questions ?? []).toHaveLength(0);

    // The first hold lifts (in the host, `scheduleLimitWake` fires here and calls `retry()`).
    const first = limitHold('personal', 'claude-opus-5-5', clock.now)!;
    clock.now = first.until + 1_000;
    exhausts.clear();
    s.retry();
    await until(() => run.served.length === 3);
    expect(run.served[2].model).toBe('claude-opus-5-5');
    expect(run.served[2].task).toBe(String(task.id));
  });

  it('is woken by the soonest reset without anyone pressing anything', () => {
    const src = readFileSync(join(import.meta.dirname, 'index.ts'), 'utf8');
    expect(src).toMatch(/function holdAccount\([\s\S]*?scheduleLimitWake\(\);/);
    expect(src).toMatch(/function scheduleLimitWake\(\)[\s\S]*?retryLanes\(s\);/);
    // And each lane's cap read answers `rerouted` when a stand-in exists.
    for (const Enum of ['TriageSpawn', 'TaskSpawn', 'ValidateSpawn']) {
      expect(src).toContain(`capped === 'rerouted' ? ${Enum}.rerouted : ${Enum}.skipped`);
    }
    expect(src).toMatch(/limit: (triaged|worked|ran)\.limit/);
  });
});

describe('the other two lanes go straight round on `rerouted` as well', () => {
  it('triage: re-serves the message at once, with no come-back rest', async () => {
    const msg = await insertMessage(db, 'a message the capped model was triaging');
    const seen: number[] = [];
    let first = true;
    const s = createTriageSupervisor({
      connect: () => Promise.resolve(db),
      spawn: async m => {
        seen.push(Date.now());
        if (first) {
          first = false;
          return TriageSpawn.rerouted;
        }
        await markMessageProcessed(db, m.id);
        return TriageSpawn.worked;
      },
    });
    sup = s;
    s.start();
    await until(() => seen.length === 2);
    expect(seen).toHaveLength(2);
    expect(seen[1] - seen[0]).toBeLessThan(2_000);
    void msg;
  });

  it('validate: re-runs the same id at once', async () => {
    const seen: string[] = [];
    const s = createValidateSupervisor({
      spawn: async id => {
        seen.push(id);
        return seen.length === 1 ? ValidateSpawn.rerouted : ValidateSpawn.worked;
      },
      taskState: async () => 'validating',
    });
    sup = { stop: async () => void (await s.stop()) };
    s.start();
    s.enqueue('task:a');
    await until(() => seen.length === 2);
    expect(seen).toEqual(['task:a', 'task:a']);
  });
});
