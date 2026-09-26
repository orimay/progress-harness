// oxlint-disable typescript/require-await -- a stand-in for an async port is `async` because the
// PORT is (`spawn` returns a promise), not because its body has anything to await.
import type { Surreal } from 'surrealdb';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { LaneStep, Profile } from '../shared/protocol.ts';
import type { TaskRecord } from '../tracker/db/schema.ts';
import type { OpencodeExport } from './session-transfer.ts';
import { createMemDb } from '../tracker/db/engine.ts';
import { appendWorkLog, getTask, insertTask, updateTaskFields } from '../tracker/db/tasks.ts';
import {
  clearAllSessionLimits,
  detectSessionLimit,
  noteSessionLimit,
  pickFor,
} from './session-limit.ts';
import { createTaskSupervisor, TaskSpawn } from './task-supervisor.ts';
import {
  claudeTranscriptPath,
  markContext,
  type OpencodeCli,
  planOpencodeSession,
  planSession,
} from './worker-sessions.ts';

/**
 * A WORKER THAT RUNS OUT OF TOKENS IS CONTINUED BY THE FALLBACK, IN THE SAME CONVERSATION.
 *
 * USER MESSAGE, 2026-09-25: "When one agent fails (e.g. ran out of tokens), another one must pick
 * up its work and continue where it left off. That's one of the reasons we have fallback models."
 *
 * Each part has its own tests: the cap is read and held on the account (`session-limit.test.ts`),
 * a capped run leaves the task in progress and the lane serves it again
 * (`session-limit-continues.test.ts`), and a resume spawn continues the task's own session on
 * another account or family (`worker-sessions.test.ts`). This file runs them TOGETHER, so it fails
 * if any link between them breaks: the lane goes straight round on a stand-in (`rerouted`), serves
 * the SAME task still `in_progress` (so the spawn is a resume), the walk picks the stand-in, and
 * the stand-in's session plan continues the capped worker's conversation instead of opening one.
 *
 * REAL: the task supervisor on the in-memory tracker, the fallback walk (`pickFor`), the cap read
 * and hold, and the session planners writing a real record under a temp `.guide/`. STAND-INS: the
 * CLI process (this test writes the transcript it would have written, and prints the cap it would
 * have printed) and opencode's session store. The spawn mirrors the task lane's in `index.ts`:
 * `runnableFor` → `runWorker` (`resume: task.state === 'in_progress'`) → `readTaskRun` (the cap is
 * read first; a configured stand-in returns `rerouted`).
 */

/** Fixed zero vector on the schema's 384 dimensions — keeps these cases off the real embedder. */
const NO_EMBED = { embedding: Array.from({ length: 384 }, () => 0) };

/** The sentence measured in the wild on 2026-09-21, 22:24 (`.guide/harness.log`). */
const CAPPED_TAIL = 'Running… \n\nYou’ve hit your session limit · resets 1:20am (Europe/Amsterdam)';

const EARLIER = 'read tracker/step.ts and wired the reader; the tests are next';

async function until(cond: () => boolean, ms = 5_000): Promise<void> {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    if (cond()) return;
    await new Promise(resolve => setTimeout(resolve, 25));
  }
}

let db: Surreal;
let root: string;
let home: string;
let sup: ReturnType<typeof createTaskSupervisor> | undefined;

/** opencode's session store: this test plays `opencode session list/export/import`. */
let imported: Map<string, OpencodeExport>;
const fakeOpencode: OpencodeCli = {
  list: async () =>
    [...imported.values()].map(s => ({ id: s.info.id, title: String(s.info.title) })),
  export: async (_cwd, id) => structuredClone(imported.get(id)!),
  import: async (_cwd, session) => {
    imported.set(session.info.id, structuredClone(session));
  },
};

beforeEach(async () => {
  clearAllSessionLimits();
  imported = new Map();
  ({ db } = await createMemDb(`harness-fallback-resumes_${Date.now()}`));
  root = mkdtempSync(join(tmpdir(), 'fallback-resumes-root-'));
  home = mkdtempSync(join(tmpdir(), 'fallback-resumes-home-'));
  mkdirSync(join(root, '.guide'));
});

afterEach(async () => {
  await sup?.stop();
  sup = undefined;
  clearAllSessionLimits();
  await db.close();
  rmSync(root, { recursive: true, force: true });
  rmSync(home, { recursive: true, force: true });
});

interface Run {
  profile: string;
  state: string;
  args: string[];
  resumed: boolean;
}

/**
 * The task lane with the CLI replaced by a script: the first run gets partway, logs it, and dies
 * on the cap; the next one — whatever the walk picks — finishes the task.
 */
function lane(profiles: Profile[], steps: LaneStep[]) {
  const runs: Run[] = [];
  const spawn = async (task: TaskRecord): Promise<TaskSpawn> => {
    // `runnableFor`: the walk over the lane's chain, skipping a capped account.
    const { assignment } = pickFor({
      role: 'task',
      steps,
      profiles,
      defaultModel: 'claude-opus-5',
    });
    if (!assignment) return TaskSpawn.skipped;
    const taskId = String(task.id);
    const resume = task.state === 'in_progress';
    // `runWorker`: the conversation the worker runs in.
    const plan =
      assignment.profile.backend === 'claude'
        ? await planSession({
            root,
            role: 'task',
            task: taskId,
            configDir: assignment.profile.claudeConfigDir ?? '',
            resume,
            continueSessions: true,
            home,
          })
        : await planOpencodeSession({
            root,
            role: 'task',
            task: taskId,
            resume,
            continueSessions: true,
            model: assignment.model,
            opencode: fakeOpencode,
          });
    runs.push({ profile: assignment.profile.name, state: String(task.state), ...plan });
    if (runs.length === 1) {
      // The CLI writes the conversation under the id it was pinned to, and the worker logs a step.
      const id = plan.args[1];
      const file = claudeTranscriptPath(assignment.profile.claudeConfigDir ?? '', root, id, home);
      mkdirSync(dirname(file), { recursive: true });
      writeFileSync(
        file,
        [
          { type: 'user', uuid: 'u1', message: { role: 'user', content: 'work the task' } },
          {
            type: 'assistant',
            uuid: 'a1',
            parentUuid: 'u1',
            message: { role: 'assistant', content: [{ type: 'text', text: EARLIER }] },
          },
        ]
          .map(l => JSON.stringify(l))
          .join('\n') + '\n',
      );
      await appendWorkLog(db, task.id, EARLIER);
      // `runWorker` on exit: the run was metered short, so it may be continued.
      markContext(root, 'task', taskId, 40_000);
      // `readTaskRun`: the cap is read first, held on the account, and a stand-in means go round.
      const limit = detectSessionLimit(CAPPED_TAIL);
      noteSessionLimit({
        profile: assignment.profile.name,
        model: assignment.model,
        limit: limit!,
      });
      const standIn = pickFor({ role: 'task', steps, profiles, defaultModel: 'claude-opus-5' });
      return standIn.assignment ? TaskSpawn.rerouted : TaskSpawn.skipped;
    }
    await updateTaskFields(db, task.id, { state: 'done' }, NO_EMBED);
    return TaskSpawn.worked;
  };
  return { runs, spawn };
}

describe('a worker that runs out of tokens mid-task, with a fallback configured', () => {
  const work = (): Profile => ({
    name: 'claude:work',
    backend: 'claude',
    models: ['claude-opus-5'],
    claudeConfigDir: join(home, 'work'),
  });
  const head: LaneStep = { profile: 'claude:work', model: 'claude-opus-5' };

  it('is continued at once by the fallback account, on the same task, in the same session', async () => {
    const personal: Profile = {
      name: 'claude:personal',
      backend: 'claude',
      models: ['claude-sonnet-5'],
      claudeConfigDir: join(home, 'personal'),
    };
    const task = await insertTask(db, { title: 'long task', summary: 'long' }, NO_EMBED);
    const l = lane(
      [work(), personal],
      [head, { profile: 'claude:personal', model: 'claude-sonnet-5' }],
    );
    sup = createTaskSupervisor({ connect: () => Promise.resolve(db), spawn: l.spawn });
    sup.start();
    await until(() => l.runs.length === 2);

    const [first, second] = l.runs;
    expect(first).toMatchObject({ profile: 'claude:work', state: 'open', resumed: false });
    expect(first.args[0]).toBe('--session-id');
    // The fallback model on the other account, straight away, on the task still in progress …
    expect(second).toMatchObject({ profile: 'claude:personal', state: 'in_progress' });
    // … resuming the capped worker's own conversation, carried into its account's store.
    expect(second).toMatchObject({ resumed: true, args: ['--resume', first.args[1]] });
    const carried = claudeTranscriptPath(personal.claudeConfigDir!, root, first.args[1], home);
    expect(readFileSync(carried, 'utf8')).toContain(EARLIER);

    let after = await getTask(db, task.id);
    for (let i = 0; i < 40 && after?.state !== 'done'; i++) {
      await new Promise(resolve => setTimeout(resolve, 25));
      after = await getTask(db, task.id);
    }
    expect(after?.state).toBe('done');
    expect(after?.work_log).toEqual([EARLIER]);
  });

  it('is continued by an opencode fallback, with the Claude conversation carried over', async () => {
    const oc: Profile = { name: 'opencode', backend: 'opencode', models: ['gpt-5-codex'] };
    await insertTask(db, { title: 'long task', summary: 'long' }, NO_EMBED);
    const l = lane([work(), oc], [head, { profile: 'opencode', model: 'gpt-5-codex' }]);
    sup = createTaskSupervisor({ connect: () => Promise.resolve(db), spawn: l.spawn });
    sup.start();
    await until(() => l.runs.length === 2);

    const [, second] = l.runs;
    expect(second).toMatchObject({ profile: 'opencode', state: 'in_progress', resumed: true });
    expect(second.args[0]).toBe('--session');
    const session = imported.get(second.args[1]);
    expect(JSON.stringify(session?.messages)).toContain(EARLIER);
  });
});
