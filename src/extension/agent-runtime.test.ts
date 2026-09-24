import { chmodSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  footprintOf,
  parseStepBlocks,
  planWorker,
  VALIDATOR_DENIED_TOOLS,
  type WorkerBrief,
  workerCommand,
} from './agent-runtime.ts';
import { WorkerShapes } from './worker-shapes.ts';

/**
 * Does the per-stage effort level REACH the worker process? Presence in a dropdown proves nothing,
 * so this asserts on the real command assembly (`workerCommand`, the same function `planWorker`
 * spawns with) and then on the argv a REAL spawned child actually received, via a stub `claude`
 * earlier on PATH that writes its own arguments to a file.
 */

const briefOf = (over: Partial<WorkerBrief>): WorkerBrief => ({
  role: 'task',
  model: 'claude-sonnet-5',
  profile: { name: 'default', backend: 'claude', models: [] },
  brief: 'test brief',
  guideCliBin: '/fake/guide',
  nodeBin: '/fake/node',
  projectRoot: process.cwd(),
  idleMs: 30_000,
  ...over,
});

describe('the validate lane cannot edit the tree it judges', () => {
  it('denies every editing tool to a validate worker, and to no other role', () => {
    const { args } = workerCommand(briefOf({ role: 'validate' }));
    const i = args.indexOf('--disallowedTools');
    expect(i).toBeGreaterThan(-1);
    expect(args.slice(i + 1, i + 1 + VALIDATOR_DENIED_TOOLS.length)).toEqual(
      VALIDATOR_DENIED_TOOLS,
    );
    for (const role of ['task', 'triage'] as const)
      expect(workerCommand(briefOf({ role })).args).not.toContain('--disallowedTools');
  });

  it('leaves Bash alone — the check is what the validator is there to run', () => {
    expect(VALIDATOR_DENIED_TOOLS).not.toContain('Bash');
  });
});

describe('worker command carries the chosen effort level', () => {
  it('passes a claude effort level as --effort, right after --model', () => {
    const { cmd, args } = workerCommand(briefOf({ effort: 'xhigh' }));
    expect(cmd.endsWith('claude')).toBe(true);
    const i = args.indexOf('--effort');
    expect(i).toBeGreaterThan(args.indexOf('--model'));
    expect(args[i + 1]).toBe('xhigh');
  });

  it('omits the flag entirely when no effort is set (CLI default)', () => {
    expect(workerCommand(briefOf({})).args).not.toContain('--effort');
  });

  it('passes an opencode effort level as --variant, its own name for one', () => {
    const { args } = workerCommand(
      briefOf({
        model: 'opencode-go/glm-5.3',
        effort: 'max',
        profile: { name: 'oc', backend: 'opencode', models: [] },
      }),
    );
    expect(args.slice(0, 4)).toEqual(['run', '--print-logs', '--model', 'opencode-go/glm-5.3']);
    const i = args.indexOf('--variant');
    expect(args[i + 1]).toBe('max');
  });

  it('omits --variant for opencode when no effort is set', () => {
    const { args } = workerCommand(
      briefOf({
        model: 'opencode-go/glm-5.3',
        profile: { name: 'oc', backend: 'opencode', models: [] },
      }),
    );
    expect(args).not.toContain('--variant');
  });

  it('resolves `claude` to an absolute path when one exists, and falls back to the bare name', () => {
    // Both halves of the resolution, driven through the real lookup rather than a stub of it:
    // exec.ts searches PATH first, then a handful of conventional HOME locations.
    const dir = mkdtempSync(join(tmpdir(), 'ph-claude-resolve-'));
    const stub = join(dir, 'claude');
    writeFileSync(stub, '#!/bin/sh\nexit 0\n');
    chmodSync(stub, 0o755);
    const empty = mkdtempSync(join(tmpdir(), 'ph-claude-empty-'));

    const previousPath = process.env.PATH;
    const previousHome = process.env.HOME;
    try {
      process.env.PATH = dir;
      process.env.HOME = empty;
      expect(workerCommand(briefOf({})).cmd).toBe(stub);

      // Nothing named `claude` anywhere the resolver looks: the bare name is still what we spawn.
      process.env.PATH = empty;
      expect(workerCommand(briefOf({})).cmd).toBe('claude');
    } finally {
      process.env.PATH = previousPath;
      process.env.HOME = previousHome;
    }
  });

  it('the spawned process really receives --effort <level> in its argv', async () => {
    // A stub `claude` earlier on PATH than the real one, which records the argv it was handed.
    const dir = mkdtempSync(join(tmpdir(), 'ph-effort-argv-'));
    const argvFile = join(dir, 'argv.txt');
    const stub = join(dir, 'claude');
    writeFileSync(
      stub,
      `#!/bin/sh\nprintf '%s\\n' "$@" > ${JSON.stringify(argvFile)}\ncat > /dev/null\n`,
    );
    chmodSync(stub, 0o755);

    const previousPath = process.env.PATH;
    process.env.PATH = `${dir}:${previousPath ?? ''}`;
    try {
      const out = await planWorker(briefOf({ effort: 'max', model: 'claude-opus-5' }))();
      expect(out.code).toBe(0);
    } finally {
      process.env.PATH = previousPath;
    }

    const argv = readFileSync(argvFile, 'utf8').split('\n').filter(Boolean);
    expect(argv).toContain('--effort');
    expect(argv[argv.indexOf('--effort') + 1]).toBe('max');
    expect(argv[argv.indexOf('--model') + 1]).toBe('claude-opus-5');
  });
});

describe('a run ends on a RULING, never on a clock', () => {
  /** A stub `claude` that lives for `lifeMs`, ticking a real step block every `beatMs` (0 = never
   *  makes a sound). It writes blocks in the shim's own format, so the heartbeat is measured
   *  through `drainStepLog` rather than through a test-only signal. */
  const stubWorker = (dir: string, lifeMs: number, beatMs: number): string => {
    const req = Buffer.from(JSON.stringify({ page: 'progress', task: 'task:a' }), 'utf8').toString(
      'base64',
    );
    const beat =
      beatMs > 0
        ? `  printf '# req ${req}\\nlogged\\n--end--\\n' >> "$GUIDE_STEP_LOG"\n  sleep ${beatMs / 1000}\n`
        : `  sleep ${lifeMs / 1000}\n`;
    const rounds = beatMs > 0 ? Math.ceil(lifeMs / beatMs) : 1;
    const stub = join(dir, 'claude');
    writeFileSync(
      stub,
      `#!/bin/sh\ncat > /dev/null\nfor i in $(seq ${rounds}); do\n${beat}done\nexit 0\n`,
    );
    chmodSync(stub, 0o755);
    return stub;
  };

  const withStubbedPath = async <T>(dir: string, fn: () => Promise<T>): Promise<T> => {
    const previousPath = process.env.PATH;
    process.env.PATH = `${dir}:${previousPath ?? ''}`;
    try {
      return await fn();
    } finally {
      process.env.PATH = previousPath;
    }
  };

  it('lets a worker outlive the window as long as it keeps calling the tracker', async () => {
    // MEASURED 2026-09-17: under a wall-clock ceiling, a worker 30 minutes into a task — logging
    // all the way — was SIGTERMed for being slow, and everything it had not written down went with
    // it. Talking is what proves a run is alive; taking a long time is not evidence of anything.
    const dir = mkdtempSync(join(tmpdir(), 'ph-idle-live-'));
    stubWorker(dir, 3_000, 500);
    const out = await withStubbedPath(dir, () => planWorker(briefOf({ idleMs: 1_500 }))());
    expect(out.canceled).toBe(false);
    expect(out.code).toBe(0);
    expect(out.durationMs).toBeGreaterThan(1_500);
  }, 20_000);

  it('LEAVES a silent worker running when no supervisor is attached', async () => {
    // The old behaviour killed it here, on the timer alone. A host that declines to supervise must
    // not be able to end a run: silence is a reason to LOOK, and nobody is looking.
    const dir = mkdtempSync(join(tmpdir(), 'ph-idle-nosup-'));
    stubWorker(dir, 3_000, 0);
    const out = await withStubbedPath(dir, () => planWorker(briefOf({ idleMs: 500 }))());
    expect(out.canceled).toBe(false);
    expect(out.stopped).toBeUndefined();
    expect(out.code).toBe(0);
    // It lived out its own life rather than the window's.
    expect(out.durationMs).toBeGreaterThan(2_500);
  }, 40_000);

  it('asks the supervisor about a silent worker, and keeps it on a `wait` ruling', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'ph-idle-wait-'));
    // Long enough to outlive a watchdog tick (the poll is 5s), silent the whole way.
    stubWorker(dir, 8_000, 0);
    const reports: number[] = [];
    const out = await withStubbedPath(dir, () =>
      planWorker(
        briefOf({
          idleMs: 500,
          onSilence: report => {
            reports.push(report.quietMs);
            return { action: 'wait', reason: 'a test run is in flight' };
          },
        }),
      )(),
    );
    expect(reports.length).toBeGreaterThan(0);
    expect(out.canceled).toBe(false);
    expect(out.log.some(l => l.includes('a test run is in flight'))).toBe(true);
  }, 40_000);

  it('stops a silent worker ONLY when the supervisor rules that it should, and carries its words', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'ph-idle-wedged-'));
    stubWorker(dir, 30_000, 0);
    const out = await withStubbedPath(dir, () =>
      planWorker(
        briefOf({
          idleMs: 1_000,
          subject: 'task:a',
          onSilence: report => {
            expect(report.role).toBe('task');
            expect(report.subject).toBe('task:a');
            expect(report.pid).toBeGreaterThan(0);
            return { action: 'stop', reason: 'nothing is running under it', release: true };
          },
        }),
      )(),
    );
    expect(out.canceled).toBe(true);
    expect(out.stopped).toEqual({ reason: 'nothing is running under it', release: true });
    // Stopped on the ruling, not on some fixed run length: far short of the 30s it wanted.
    expect(out.durationMs).toBeLessThan(15_000);
  }, 40_000);

  it('never acts on a ruling about a worker that has spoken since — the ruling is stale', async () => {
    // The judge reads a transcript for a minute or two. A worker that logs a step meanwhile has
    // answered the only question being asked, and a `stop` that lands afterwards would kill a run
    // that is demonstrably alive.
    const dir = mkdtempSync(join(tmpdir(), 'ph-idle-stale-'));
    stubWorker(dir, 4_000, 700);
    const out = await withStubbedPath(dir, () =>
      planWorker(
        briefOf({
          idleMs: 500,
          // Deliberates for longer than the worker's heartbeat, then says to stop.
          onSilence: () =>
            new Promise(resolve =>
              setTimeout(() => {
                resolve({ action: 'stop', reason: 'too late' });
              }, 1_500),
            ),
        }),
      )(),
    );
    expect(out.canceled).toBe(false);
    expect(out.stopped).toBeUndefined();
  }, 40_000);
});

describe('what a worker DID, read from the calls it made', () => {
  /** Classify a whole session the way `readStepLog` does after the subprocess exits. */
  const shape = (log: string) => footprintOf(parseStepBlocks(log));

  it('calls the 30-resume loop what it was: a plan, not work', () => {
    // THE SHAPE THAT BROKE THE LANE. `progress` is the worker writing down what it means to do
    // next — a resumed worker writes it BEFORE doing the thing — so a session that got no further
    // has left an intention behind, not a result. Every lane that treated this as work respawned
    // on it forever.
    expect(shape(WorkerShapes.resumedAndPlanned)).toBe('logged');
  });

  it('knows a finished unit of work from an unfinished one', () => {
    // `ended` is the ONLY footprint that means a validator has something to check.
    expect(shape(WorkerShapes.finished)).toBe('ended');
    expect(shape(WorkerShapes.parkedQuestion)).toBe('ended');
    expect(shape(WorkerShapes.changedSomething)).toBe('changed');
  });

  it('separates a session that only looked from one that never arrived', () => {
    expect(shape(WorkerShapes.readOnly)).toBe('read');
    expect(shape(WorkerShapes.silent)).toBe('silent');
  });

  it('reads a page it has never heard of as a write, not as a spin', () => {
    // The tracker gains pages; this file does not always gain them at the same time. Being wrong
    // this way costs one extra dispatch. Being wrong the other way is the 45-minute loop.
    const unknown =
      WorkerShapes.readOnly +
      `# req ${Buffer.from(JSON.stringify({ page: 'teleport' })).toString('base64')}\nsomething new\n--end--\n`;
    expect(shape(unknown)).toBe('changed');
  });
});
