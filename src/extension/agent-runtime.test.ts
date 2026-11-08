import { type ChildProcess, execFileSync, spawn } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  adoptWorker,
  footprintOf,
  parseStepBlocks,
  planWorker,
  type StepObservation,
  VALIDATOR_DENIED_TOOLS,
  type WorkerBrief,
  workerCommand,
} from './agent-runtime.ts';
import { listClaims, type WorkerClaim } from './worker-registry.ts';
import { WorkerShapes } from './worker-shapes.ts';
import { slow } from '../test-scale.ts';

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
  guideCliBin: process.execPath, // must exist: `missingWorkerFiles` refuses to spawn otherwise
  nodeBin: process.execPath,
  projectRoot: process.cwd(),
  idleMs: 30_000,
  ...over,
});

describe('the validate lane cannot edit the tree it judges', () => {
  it('denies every editing tool to a validate worker, and to no other role', async () => {
    const { args } = workerCommand(briefOf({ role: 'validate' }));
    const i = args.indexOf('--disallowedTools');
    expect(i).toBeGreaterThan(-1);
    expect(args[i + 1]).toBe(VALIDATOR_DENIED_TOOLS.join(','));
    for (const role of ['task', 'triage'] as const)
      expect(workerCommand(briefOf({ role })).args).not.toContain(
        '--disallowedTools',
      );
  });

  it('leaves Bash alone — the check is what the validator is there to run', async () => {
    expect(VALIDATOR_DENIED_TOOLS).not.toContain('Bash');
  });

  it('skips permission prompts and carries no allow-list, so npm checks can run', async () => {
    const { args } = workerCommand(briefOf({ role: 'validate' }));
    expect(args).toContain('--dangerously-skip-permissions');
    expect(args).not.toContain('--allowedTools');
  });
});

describe('worker command carries the chosen effort level', () => {
  it('passes a claude effort level as --effort, right after --model', async () => {
    const { cmd, args } = workerCommand(briefOf({ effort: 'xhigh' }));
    expect(cmd.endsWith('claude')).toBe(true);
    const i = args.indexOf('--effort');
    expect(i).toBeGreaterThan(args.indexOf('--model'));
    expect(args[i + 1]).toBe('xhigh');
  });

  it('omits the flag entirely when no effort is set (CLI default)', async () => {
    expect(workerCommand(briefOf({})).args).not.toContain('--effort');
  });

  it('passes an opencode effort level as --variant, its own name for one', async () => {
    const { args } = workerCommand(
      briefOf({
        model: 'opencode-go/glm-5.3',
        effort: 'max',
        profile: { name: 'oc', backend: 'opencode', models: [] },
      }),
    );
    expect(args.slice(0, 4)).toEqual([
      'run',
      '--print-logs',
      '--model',
      'opencode-go/glm-5.3',
    ]);
    const i = args.indexOf('--variant');
    expect(args[i + 1]).toBe('max');
  });

  it('omits --variant for opencode when no effort is set', async () => {
    const { args } = workerCommand(
      briefOf({
        model: 'opencode-go/glm-5.3',
        profile: { name: 'oc', backend: 'opencode', models: [] },
      }),
    );
    expect(args).not.toContain('--variant');
  });

  it('resolves `claude` to an absolute path when one exists, and falls back to the bare name', async () => {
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
      const out = await planWorker(
        briefOf({ effort: 'max', model: 'claude-opus-5' }),
      )();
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
    const req = Buffer.from(
      JSON.stringify({ page: 'progress', task: 'task:a' }),
      'utf8',
    ).toString('base64');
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

  const withStubbedPath = async <T>(
    dir: string,
    fn: () => Promise<T>,
  ): Promise<T> => {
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
    const out = await withStubbedPath(dir, () =>
      planWorker(briefOf({ idleMs: 1_500 }))(),
    );
    expect(out.canceled).toBe(false);
    expect(out.code).toBe(0);
    expect(out.durationMs).toBeGreaterThan(1_500);
  }, slow(20_000));

  it('LEAVES a silent worker running when no supervisor is attached', async () => {
    // The old behaviour killed it here, on the timer alone. A host that declines to supervise must
    // not be able to end a run: silence is a reason to LOOK, and nobody is looking.
    const dir = mkdtempSync(join(tmpdir(), 'ph-idle-nosup-'));
    stubWorker(dir, 3_000, 0);
    const out = await withStubbedPath(dir, () =>
      planWorker(briefOf({ idleMs: 500 }))(),
    );
    expect(out.canceled).toBe(false);
    expect(out.stopped).toBeUndefined();
    expect(out.code).toBe(0);
    // It lived out its own life rather than the window's.
    expect(out.durationMs).toBeGreaterThan(2_500);
  }, slow(40_000));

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
  }, slow(40_000));

  it('stops a silent worker ONLY when the supervisor rules that it should, and carries its words', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'ph-idle-wedged-'));
    // Lives far past the test's own cap: only the ruling can end it in time.
    stubWorker(dir, 3_600_000, 0);
    const out = await withStubbedPath(dir, () =>
      planWorker(
        briefOf({
          idleMs: 1_000,
          subject: 'task:a',
          onSilence: report => {
            expect(report.role).toBe('task');
            expect(report.subject).toBe('task:a');
            expect(report.pid).toBeGreaterThan(0);
            return {
              action: 'stop',
              reason: 'nothing is running under it',
              release: true,
            };
          },
        }),
      )(),
    );
    expect(out.canceled).toBe(true);
    expect(out.stopped).toEqual({
      reason: 'nothing is running under it',
      release: true,
    });
    // Stopped on the ruling, not on its own exit: far short of the hour it wanted.
    expect(out.durationMs).toBeLessThan(3_600_000);
  }, slow(40_000));

  it('asks the judge about a triage run past its bound even while it keeps making tracker calls, and acts on its stop', async () => {
    // MEASURED 2026-10-28: an OC triage run spent 1404s on one message, logging all the way, and
    // nobody looked — the judge was only ever asked about silence.
    const dir = mkdtempSync(join(tmpdir(), 'ph-triage-bound-'));
    stubWorker(dir, 30_000, 400);
    const reports: { quietMs: number; overrunMs?: number }[] = [];
    const out = await withStubbedPath(dir, () =>
      planWorker(
        briefOf({
          role: 'triage',
          idleMs: 60_000,
          runBoundMs: 1_000,
          onSilence: report => {
            reports.push({ quietMs: report.quietMs, overrunMs: report.overrunMs });
            return { action: 'stop', reason: 'triage looping on one message' };
          },
        }),
      )(),
    );
    expect(reports.length).toBe(1);
    expect(reports[0].quietMs).toBeLessThan(5_000);
    expect(reports[0].overrunMs).toBeGreaterThanOrEqual(1_000);
    expect(out.canceled).toBe(true);
    expect(out.stopped?.reason).toBe('triage looping on one message');
    expect(out.durationMs).toBeLessThan(15_000);
  }, slow(40_000));

  it('does not bound a triage run that finishes inside its bound', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'ph-triage-inbound-'));
    stubWorker(dir, 2_000, 400);
    let asked = 0;
    const out = await withStubbedPath(dir, () =>
      planWorker(
        briefOf({
          role: 'triage',
          idleMs: 60_000,
          runBoundMs: 20_000,
          onSilence: () => {
            asked++;
            return { action: 'stop', reason: 'x' };
          },
        }),
      )(),
    );
    expect(asked).toBe(0);
    expect(out.canceled).toBe(false);
    expect(out.code).toBe(0);
  }, slow(40_000));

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
  }, slow(40_000));
});

describe('a worker outlives the host that spawned it', () => {
  /** A stub `claude` that prints 40 stdout lines (and 40 stderr lines) at once: under full-suite
   *  load 40 forked `sleep`s alone ran past a 20s test timeout. */
  const tickingStub = (dir: string): void => {
    writeFileSync(
      join(dir, 'claude'),
      `#!/bin/sh\ncat > /dev/null\ni=0\nwhile [ $i -lt 40 ]; do\n  echo "tick $i"\n  echo "warn $i" >&2\n  i=$((i+1))\ndone\n`,
    );
    chmodSync(join(dir, 'claude'), 0o755);
  };

  const alive = (pid: number): boolean => {
    try {
      process.kill(pid, 0);
      return true;
    } catch {
      return false;
    }
  };

  it('reads stdout and stderr from the run-dir files while the host is alive', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'ph-outlive-read-'));
    tickingStub(dir);
    const chunks: string[] = [];
    const previousPath = process.env.PATH;
    process.env.PATH = `${dir}:${previousPath ?? ''}`;
    try {
      const out = await planWorker(briefOf({ onChunk: c => chunks.push(c) }))();
      expect(out.code).toBe(0);
      expect(chunks.join('')).toContain('tick 39');
      expect(out.stdoutTail).toContain('tick 0');
      expect(
        out.log.some(l => l.startsWith('stderr: ') && l.includes('warn')),
      ).toBe(true);
    } finally {
      process.env.PATH = previousPath;
    }
  }, slow(20_000));

  /** Start a worker through `planWorker` inside a plain node HOST process, which prints the claim the
   *  registry holds for it and then waits — to be killed the way a window reload kills it. TMPDIR
   *  points the registry and the run dir into the test's own dir, away from the real one. */
  const startInHost = async (
    dir: string,
  ): Promise<{ host: ChildProcess; claim: WorkerClaim }> => {
    const runtime = join(import.meta.dirname, 'agent-runtime.ts');
    const host = join(dir, 'host.mjs');
    writeFileSync(
      host,
      `
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
const { planWorker } = await import(${JSON.stringify(runtime)});
void planWorker({
  role: 'task', model: 'm', profile: { name: 'default', backend: 'claude', models: [] },
  brief: 'b', guideCliBin: process.execPath, nodeBin: process.execPath, projectRoot: ${JSON.stringify(dir)},
  subject: 'task:a', agent: 'worker-task', idleMs: 60_000,
})();
const registry = join(tmpdir(), 'progress-harness', 'workers.json');
const poll = setInterval(() => {
  try {
    const claims = JSON.parse(readFileSync(registry, 'utf8'));
    if (claims.length) { process.stdout.write(JSON.stringify(claims[0]) + '\\n'); clearInterval(poll); }
  } catch {}
}, 50);
setInterval(() => {}, 1000);
`,
    );
    const child = spawn(process.execPath, [host], {
      env: {
        ...process.env,
        TMPDIR: dir,
        PROGRESS_HARNESS_STATE_DIR: join(dir, 'progress-harness'),
        PATH: `${dir}:${process.env.PATH ?? ''}`,
      },
      stdio: ['ignore', 'pipe', 'inherit'],
    });
    const claim = await new Promise<WorkerClaim>((resolve, reject) => {
      let buf = '';
      child.stdout.on('data', (d: Buffer) => {
        buf += d.toString();
        const nl = buf.indexOf('\n');
        if (nl !== -1) resolve(JSON.parse(buf.slice(0, nl)) as WorkerClaim);
      });
      child.on('exit', code => {
        reject(new Error(`host exited early (${code})`));
      });
    });
    return { host: child, claim };
  };

  it('keeps running, and writing to its run dir, after the host process is killed', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'ph-outlive-kill-'));
    // Ticks until the test says stop, so a loaded machine cannot run it out before it is watched.
    const stop = join(dir, 'stop');
    writeFileSync(
      join(dir, 'claude'),
      `#!/bin/sh\ncat > /dev/null\ni=0\nwhile [ ! -f ${JSON.stringify(stop)} ] && [ $i -lt 600 ]; do\n  echo "tick $i"\n  i=$((i+1))\n  sleep 0.1\ndone\n`,
    );
    chmodSync(join(dir, 'claude'), 0o755);
    const { host: child, claim } = await startInHost(dir);
    const written = (): string => {
      try {
        return readFileSync(join(claim.runDir!, 'stdout.log'), 'utf8');
      } catch {
        return '';
      }
    };
    /** Until stdout.log holds more than `than` characters, or the worker is gone. */
    const grownPast = async (than: number): Promise<string> => {
      for (;;) {
        const now = written();
        if (now.length > than || !alive(claim.pid)) return now;
        await new Promise(r => setTimeout(r, 50));
      }
    };
    try {
      expect(claim.runDir).toBeDefined();
      expect(claim.agent).toBe('worker-task');
      expect(claim.startedAt).toBeDefined();

      child.kill('SIGKILL');
      await new Promise(r => child.once('exit', r));

      expect(alive(child.pid!)).toBe(false);
      expect(alive(claim.pid)).toBe(true);
      const before = written().length;
      const after = await grownPast(before);
      expect(alive(claim.pid)).toBe(true);
      expect(after).toMatch(/tick \d+\n$/);
    } finally {
      writeFileSync(stop, '');
      try {
        process.kill(-claim.pid, 'SIGTERM');
      } catch {
        /* already gone */
      }
      rmSync(dir, { recursive: true, force: true });
    }
  }, slow(30_000));

  it('is watched by a host that did not start it, once the one that did is gone', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'ph-outlive-adopt-'));
    // A stub that says one thing, then waits for the test to have adopted it before it says the
    // rest — so what reaches `onChunk` and `onStep` below was written AFTER the adoption.
    const gate = join(dir, 'go');
    const block = (req: object, body: string) =>
      `printf '# req ${Buffer.from(JSON.stringify(req)).toString('base64')}\\n${body}\\n--end--\\n' >> "$GUIDE_STEP_LOG"\n`;
    writeFileSync(
      join(dir, 'claude'),
      '#!/bin/sh\ncat > /dev/null\necho "before the reload"\n' +
        `while [ ! -f ${JSON.stringify(gate)} ]; do sleep 0.1; done\n` +
        'echo "after the adoption"\n' +
        block({ page: 'start', task: 'task:a' }, 'started') +
        'sleep 2.5\n' +
        block({ page: 'complete', task: 'task:a' }, 'done') +
        'exit 0\n',
    );
    chmodSync(join(dir, 'claude'), 0o755);
    const { host, claim } = await startInHost(dir);
    // The registry this test reads and `adoptWorker` releases from is the host's, not the real one.
    const previousState = process.env.PROGRESS_HARNESS_STATE_DIR;
    const previousTmp = process.env.TMPDIR;
    process.env.TMPDIR = dir;
    process.env.PROGRESS_HARNESS_STATE_DIR = join(dir, 'progress-harness');
    try {
      host.kill('SIGKILL');
      await new Promise(r => host.once('exit', r));
      expect(claim.runDir).toBeDefined();

      const chunks: string[] = [];
      const steps: StepObservation[] = [];
      const run = adoptWorker(
        { ...claim, runDir: claim.runDir! },
        {
          idleMs: 60_000,
          onChunk: c => chunks.push(c),
          onStep: s => steps.push(s),
        },
      )();
      writeFileSync(gate, '');
      const out = await run;

      expect(chunks.join('')).toContain('after the adoption');
      expect(steps.map(s => [s.page, s.task])).toEqual([
        ['start', 'task:a'],
        ['complete', 'task:a'],
      ]);
      expect(out.footprint).toBe('ended');
      expect(out.workedTaskId).toBe('task:a');
      // Not our child: the exit is seen by the pid going away, and its code is never known.
      expect(out.code).toBeNull();
      expect(out.canceled).toBe(false);
      expect((await listClaims()).some(c => c.pid === claim.pid)).toBe(false);
      expect(existsSync(claim.runDir!)).toBe(false);
    } finally {
      process.env.TMPDIR = previousTmp;
      process.env.PROGRESS_HARNESS_STATE_DIR = previousState;
      try {
        process.kill(-claim.pid, 'SIGTERM');
      } catch {
        /* already gone */
      }
      rmSync(dir, { recursive: true, force: true });
    }
  }, slow(30_000));
});

describe('what a worker DID, read from the calls it made', () => {
  /** Classify a whole session the way `readStepLog` does after the subprocess exits. */
  const shape = (log: string) => footprintOf(parseStepBlocks(log));

  it('calls the 30-resume loop what it was: a plan, not work', async () => {
    // THE SHAPE THAT BROKE THE LANE. `progress` is the worker writing down what it means to do
    // next — a resumed worker writes it BEFORE doing the thing — so a session that got no further
    // has left an intention behind, not a result. Every lane that treated this as work respawned
    // on it forever.
    expect(shape(WorkerShapes.resumedAndPlanned)).toBe('logged');
  });

  it('knows a finished unit of work from an unfinished one', async () => {
    // `ended` is the ONLY footprint that means a validator has something to check.
    expect(shape(WorkerShapes.finished)).toBe('ended');
    expect(shape(WorkerShapes.parkedQuestion)).toBe('ended');
    expect(shape(WorkerShapes.changedSomething)).toBe('changed');
  });

  it('separates a session that only looked from one that never arrived', async () => {
    expect(shape(WorkerShapes.readOnly)).toBe('read');
    expect(shape(WorkerShapes.silent)).toBe('silent');
  });

  it('reads a complete killed mid-call as ended — its request is teed before the page runs', async () => {
    // MEASURED 2026-09-26 on task:94qwi772pi7eo743nfxa: the lane stopped the worker while its
    // `complete` was finishing (exit 137), so the block never got its output or `--end--`.
    const killed =
      WorkerShapes.readOnly +
      `# req ${Buffer.from(JSON.stringify({ page: 'complete', task: 't1' })).toString('base64')}\n`;
    expect(shape(killed)).toBe('ended');
  });

  it('pairs each output with its own call when two ran at once', async () => {
    // MEASURED 2026-09-26 on task:ukcow18yttaetr2yh9rr: the final `progress` and `complete` ran
    // concurrently, and positional pairing gave `complete` the output of `progress` and read the
    // output of `complete` as a third call with no page — the supervisor's "(unknown page)".
    const enc = (page: string) =>
      Buffer.from(JSON.stringify({ page, task: 't1' })).toString('base64');
    const req = (page: string) => `# req ${enc(page)}\n`;
    const res = (page: string, exit: string, out: string) =>
      `# res ${enc(page)} ${exit}\n${out}\n--end--\n`;
    const blocks = parseStepBlocks(
      `${req('progress')}${req('complete')}${res('complete', '0', 'completed')}${res('progress', '0', 'logged')}`,
    );
    expect(blocks).toEqual([
      { page: 'progress', task: 't1', body: 'logged', exit: '0' },
      { page: 'complete', task: 't1', body: 'completed', exit: '0' },
    ]);
    expect(footprintOf(blocks)).toBe('ended');
  });

  it('records a call that failed as failed', async () => {
    const enc = Buffer.from(
      JSON.stringify({ page: 'complete', task: 't1' }),
    ).toString('base64');
    const [block] = parseStepBlocks(
      `# req ${enc}\n# res ${enc} 1\nrefused: AC2 unclaimed\n--end--\n`,
    );
    expect(block).toMatchObject({
      page: 'complete',
      exit: '1',
      body: 'refused: AC2 unclaimed',
    });
  });

  it('names what a page-less call asked for instead of calling it unknown', async () => {
    const enc = Buffer.from(JSON.stringify({ help: 'criteria' })).toString(
      'base64',
    );
    const [block] = parseStepBlocks(
      `# req ${enc}\n# res ${enc} 0\nthe rule\n--end--\n`,
    );
    expect(block).toMatchObject({ page: undefined, asked: 'help' });
  });

  it('reads a page it has never heard of as a write, not as a spin', async () => {
    // The tracker gains pages; this file does not always gain them at the same time. Being wrong
    // this way costs one extra dispatch. Being wrong the other way is the 45-minute loop.
    const unknown =
      WorkerShapes.readOnly +
      `# req ${Buffer.from(JSON.stringify({ page: 'teleport' })).toString('base64')}\nsomething new\n--end--\n`;
    expect(shape(unknown)).toBe('changed');
  });
});

describe('what a worker started does not outlive its run', () => {
  it('stops a process the worker left running in its own process group', async () => {
    // A stub `claude` that starts what `browsebot-cli open` starts — a daemon leading its OWN
    // group, so the worker-group SIGTERM cannot reach it — and then exits normally.
    const dir = mkdtempSync(join(tmpdir(), 'ph-leftover-'));
    const pidFile = join(dir, 'daemon.pid');
    const runPidFile = join(dir, 'run.pid');
    const armedFile = join(dir, 'armed');
    const sampledFile = join(dir, 'sampled');
    const stub = join(dir, 'claude');
    writeFileSync(
      stub,
      [
        '#!/bin/sh',
        `echo $$ > ${JSON.stringify(runPidFile)}`,
        'cat > /dev/null',
        `perl -e 'setpgrp(0,0); open(F, ">", $ARGV[0]); print F $$; close F; exec "sleep", "120"' ${JSON.stringify(pidFile)} &`,
        // The run ends once its own sampler has read a table holding the daemon. A fixed `sleep 5`
        // got one sample at 3 s, and under a full suite that sample could miss the run.
        'sleep 3',
        `touch ${JSON.stringify(armedFile)}`,
        `i=0; while [ ! -f ${JSON.stringify(sampledFile)} ] && [ $i -lt 200 ]; do sleep 0.1; i=$((i+1)); done`,
        'exit 0',
      ].join('\n'),
    );
    chmodSync(stub, 0o755);
    // A `ps` that marks the run as sampled once it has read a table holding the daemon. Only a
    // full-table read counts — the worker registry calls `ps -p <pid>` around the same run — and
    // only one made after the run's first sample tick: the reaps of earlier tests' runs read the
    // table through this PATH during the first second of this one. That reading holds only the run
    // and the daemon: a full table, read while 16 parallel runs of this file read theirs, ran into
    // `readProcessTable`'s timeout, 5 s then. The reap's reading after it is the real full table.
    writeFileSync(
      join(dir, 'ps'),
      [
        '#!/bin/sh',
        `[ -f ${JSON.stringify(armedFile)} ] && [ ! -f ${JSON.stringify(sampledFile)} ] && [ "$1" = -axo ] && [ "$2" = pid=,ppid=,pgid=,stat=,lstart=,command= ] || exec /bin/ps "$@"`,
        `out=$(/bin/ps -o "$2" -p "$(cat ${JSON.stringify(runPidFile)}),$(cat ${JSON.stringify(pidFile)})") || exit $?`,
        `touch ${JSON.stringify(sampledFile)}`,
        'printf "%s\\n" "$out"',
      ].join('\n'),
    );
    chmodSync(join(dir, 'ps'), 0o755);
    const previousPath = process.env.PATH;
    process.env.PATH = `${dir}:${previousPath ?? ''}`;
    let daemon = 0;
    try {
      // Its first run is slow: macOS assesses a new executable then, and under load that alone took
      // ~4.5 s of `readProcessTable`'s 5 s then. Run it once before the run, not inside the reading.
      execFileSync(join(dir, 'ps'), ['-p', String(process.pid)]);
      const out = await planWorker(briefOf({}))();
      expect(out.code).toBe(0);
      daemon = Number(readFileSync(pidFile, 'utf8'));
      expect(daemon).toBeGreaterThan(0);
      // Until the reap stops it, however long a loaded machine takes: the bound is the test's own
      // timeout, less the time the run and `finally` need.
      const deadline = Date.now() + slow(20_000);
      while (Date.now() < deadline && alive(daemon))
        await new Promise(r => setTimeout(r, 100));
      expect(alive(daemon)).toBe(false);
    } finally {
      process.env.PATH = previousPath;
      if (daemon && alive(daemon)) process.kill(daemon, 'SIGTERM');
      rmSync(dir, { force: true, recursive: true });
    }
  }, slow(45_000));

  it('stops it when the process table is read slower than the run takes to end', async () => {
    // MEASURED 2026-10-01 on task:j7yu674wr1qpy9tfje07: under a full suite one `ps` took 1.7 s, and
    // a 5 s run gets one sample at 3 s — a reading that lands after the run ended was dropped, and
    // the daemon it held was never stopped. Here `ps` hands its table back only after the run ended.
    const dir = mkdtempSync(join(tmpdir(), 'ph-leftover-'));
    const pidFile = join(dir, 'daemon.pid');
    const tableFile = join(dir, 'table');
    const readFile = join(dir, 'read');
    const releasedFile = join(dir, 'released');
    const stub = join(dir, 'claude');
    writeFileSync(
      stub,
      [
        '#!/bin/sh',
        'cat > /dev/null',
        `perl -e 'setpgrp(0,0); open(F, ">", $ARGV[0]); print F $$; close F; exec "sleep", "120"' ${JSON.stringify(pidFile)} &`,
        // The table the first reading hands back, taken here with the daemon up: under a 16-way
        // load `/bin/ps` alone took up to 4.6 s, and inside the reading it ran it, plus the wait
        // below, into `readProcessTable`'s timeout, 5 s then — a reading that never arrives tests nothing.
        `while [ ! -s ${JSON.stringify(pidFile)} ]; do sleep 0.05; done`,
        // Only the run and the daemon: a full table took seconds more under that load.
        `/bin/ps -o pid=,ppid=,pgid=,lstart=,command= -p "$$,$(cat ${JSON.stringify(pidFile)})" > ${JSON.stringify(tableFile)}`,
        // The run ends as soon as its table has been read, whenever the sample tick fires.
        `i=0; while [ ! -f ${JSON.stringify(readFile)} ] && [ $i -lt 150 ]; do sleep 0.1; i=$((i+1)); done`,
        'exit 0',
      ].join('\n'),
    );
    chmodSync(stub, 0o755);
    // The first reading is handed back only once the run has ended — the test says so when
    // `planWorker` resolves. Later readings are prompt, so a reap that does not wait for the late
    // one misses the daemon.
    writeFileSync(
      join(dir, 'ps'),
      [
        '#!/bin/sh',
        `{ [ -f ${JSON.stringify(readFile)} ] || [ "$1" != -axo ]; } && exec /bin/ps "$@"`,
        `touch ${JSON.stringify(readFile)}`,
        `while [ ! -f ${JSON.stringify(releasedFile)} ]; do sleep 0.05; done`,
        `cat ${JSON.stringify(tableFile)}`,
      ].join('\n'),
    );
    chmodSync(join(dir, 'ps'), 0o755);
    const previousPath = process.env.PATH;
    process.env.PATH = `${dir}:${previousPath ?? ''}`;
    let daemon = 0;
    try {
      // Its first run is slow: macOS assesses a new executable then, and under load that alone took
      // ~4.5 s of `readProcessTable`'s 5 s then. Run it once before the run, not inside the reading.
      execFileSync(join(dir, 'ps'), ['-p', String(process.pid)]);
      const out = await planWorker(briefOf({}))();
      writeFileSync(releasedFile, '');
      expect(out.code).toBe(0);
      daemon = Number(readFileSync(pidFile, 'utf8'));
      expect(daemon).toBeGreaterThan(0);
      // Until the reap stops it, however long a loaded machine takes: the bound is the test's own
      // timeout, less the time `finally` needs to put PATH back.
      const deadline = Date.now() + slow(20_000);
      while (Date.now() < deadline && alive(daemon))
        await new Promise(r => setTimeout(r, 100));
      expect(alive(daemon)).toBe(false);
    } finally {
      process.env.PATH = previousPath;
      if (daemon && alive(daemon)) process.kill(daemon, 'SIGTERM');
      rmSync(dir, { force: true, recursive: true });
    }
  }, slow(40_000));

  it('stops it when the run’s first reading of the process table fails', async () => {
    // MEASURED 2026-10-03: under 16 parallel runs of this file a full `ps` took up to 4.6 s, and
    // readings came back null. A null sample was dropped until the next 3 s tick, and a short run
    // had ended by then. Here the first full-table read fails, and the run ends 1 s after it.
    const dir = mkdtempSync(join(tmpdir(), 'ph-leftover-'));
    const pidFile = join(dir, 'daemon.pid');
    const failedFile = join(dir, 'failed');
    const sampledFile = join(dir, 'sampled');
    const retryFile = join(dir, 'retry');
    const stub = join(dir, 'claude');
    writeFileSync(
      stub,
      [
        '#!/bin/sh',
        'cat > /dev/null',
        `perl -e 'setpgrp(0,0); open(F, ">", $ARGV[0]); print F $$; close F; exec "sleep", "120"' ${JSON.stringify(pidFile)} &`,
        `while [ ! -s ${JSON.stringify(pidFile)} ]; do sleep 0.05; done`,
        `i=0; while [ ! -f ${JSON.stringify(failedFile)} ] && [ $i -lt 200 ]; do sleep 0.1; i=$((i+1)); done`,
        // The retry must START within 1 s, well before the next 3 s tick — a clock bound, not a
        // count of `sleep`s: under load 15 of them took 4 s. Its scan may then take seconds under
        // load, so the run stays up until the scan is done: an earlier exit left the daemon
        // re-parented, out of the sample, and the test failed on load alone.
        `perl -MTime::HiRes=sleep,time -e '$t = time + 1; sleep 0.05 until -e $ARGV[0] || time > $t' ${JSON.stringify(retryFile)}`,
        `[ -f ${JSON.stringify(retryFile)} ] && perl -MTime::HiRes=sleep,time -e '$t = time + 20; sleep 0.05 until -e $ARGV[0] || time > $t' ${JSON.stringify(sampledFile)}`,
        'exit 0',
      ].join('\n'),
    );
    chmodSync(stub, 0o755);
    // Only full-table reads made while the daemon is up count: earlier tests' reaps read through
    // this PATH too. The first fails; the next marks the run as sampled.
    writeFileSync(
      join(dir, 'ps'),
      [
        '#!/bin/sh',
        `[ -s ${JSON.stringify(pidFile)} ] && [ "$1" = -axo ] && [ "$2" = pid=,ppid=,pgid=,stat=,lstart=,command= ] || exec /bin/ps "$@"`,
        `[ -f ${JSON.stringify(failedFile)} ] || { touch ${JSON.stringify(failedFile)}; exit 1; }`,
        `touch ${JSON.stringify(retryFile)}`,
        `/bin/ps "$@" || exit $?`,
        `touch ${JSON.stringify(sampledFile)}`,
      ].join('\n'),
    );
    chmodSync(join(dir, 'ps'), 0o755);
    const previousPath = process.env.PATH;
    process.env.PATH = `${dir}:${previousPath ?? ''}`;
    let daemon = 0;
    try {
      // Its first run is slow: macOS assesses a new executable then. Not inside a reading.
      execFileSync(join(dir, 'ps'), ['-p', String(process.pid)]);
      const out = await planWorker(briefOf({}))();
      expect(out.code).toBe(0);
      daemon = Number(readFileSync(pidFile, 'utf8'));
      expect(daemon).toBeGreaterThan(0);
      const deadline = Date.now() + slow(20_000);
      while (Date.now() < deadline && alive(daemon))
        await new Promise(r => setTimeout(r, 100));
      expect(alive(daemon)).toBe(false);
    } finally {
      process.env.PATH = previousPath;
      if (daemon && alive(daemon)) process.kill(daemon, 'SIGTERM');
      rmSync(dir, { force: true, recursive: true });
    }
  }, slow(45_000));

  it('stops it when the reap’s own reading of the process table fails once', async () => {
    // The run sampled the daemon; the reap's first reading comes back null and a later one works.
    const dir = mkdtempSync(join(tmpdir(), 'ph-leftover-'));
    const pidFile = join(dir, 'daemon.pid');
    const sampledFile = join(dir, 'sampled');
    const endedFile = join(dir, 'ended');
    const failedFile = join(dir, 'failed');
    const stub = join(dir, 'claude');
    writeFileSync(
      stub,
      [
        '#!/bin/sh',
        'cat > /dev/null',
        `perl -e 'setpgrp(0,0); open(F, ">", $ARGV[0]); print F $$; close F; exec "sleep", "120"' ${JSON.stringify(pidFile)} &`,
        `while [ ! -s ${JSON.stringify(pidFile)} ]; do sleep 0.05; done`,
        `i=0; while [ ! -f ${JSON.stringify(sampledFile)} ] && [ $i -lt 200 ]; do sleep 0.1; i=$((i+1)); done`,
        `touch ${JSON.stringify(endedFile)}`,
        'exit 0',
      ].join('\n'),
    );
    chmodSync(stub, 0o755);
    // While the run lives, full-table reads work and mark it sampled; the first after it ended fails.
    writeFileSync(
      join(dir, 'ps'),
      [
        '#!/bin/sh',
        `[ -s ${JSON.stringify(pidFile)} ] && [ "$1" = -axo ] && [ "$2" = pid=,ppid=,pgid=,stat=,lstart=,command= ] || exec /bin/ps "$@"`,
        `[ -f ${JSON.stringify(endedFile)} ] && [ ! -f ${JSON.stringify(failedFile)} ] && { touch ${JSON.stringify(failedFile)}; exit 1; }`,
        `/bin/ps "$@" || exit $?`,
        `touch ${JSON.stringify(sampledFile)}`,
      ].join('\n'),
    );
    chmodSync(join(dir, 'ps'), 0o755);
    const previousPath = process.env.PATH;
    process.env.PATH = `${dir}:${previousPath ?? ''}`;
    let daemon = 0;
    try {
      execFileSync(join(dir, 'ps'), ['-p', String(process.pid)]);
      const out = await planWorker(briefOf({}))();
      expect(out.code).toBe(0);
      daemon = Number(readFileSync(pidFile, 'utf8'));
      expect(daemon).toBeGreaterThan(0);
      const deadline = Date.now() + slow(20_000);
      while (Date.now() < deadline && alive(daemon))
        await new Promise(r => setTimeout(r, 100));
      expect(alive(daemon)).toBe(false);
      expect(existsSync(failedFile)).toBe(true);
    } finally {
      process.env.PATH = previousPath;
      if (daemon && alive(daemon)) process.kill(daemon, 'SIGTERM');
      rmSync(dir, { force: true, recursive: true });
    }
  }, slow(45_000));

  it('stops a watch-mode server a Bash call backgrounded and returned from at once', async () => {
    // MEASURED 2026-10-03: a worker's `vp run storydeck &` outlived the run. The Bash-tool shell
    // exited before the first 3 s sample, so no sample ever saw the server under the worker. The
    // stub runs its tool command the way claude does — through the shell it is handed, as the
    // leader of a new process group — starts `node --watch` in the background, and ends at once.
    const dir = mkdtempSync(join(tmpdir(), 'ph-leftover-'));
    const pidFile = join(dir, 'watch.pid');
    const script = join(dir, 'server.js');
    writeFileSync(script, 'setInterval(() => {}, 1000);\n');
    const stub = join(dir, 'claude');
    writeFileSync(
      stub,
      [
        '#!/bin/sh',
        'cat > /dev/null',
        // Single-quoted, so `$!` is the inner shell's.
        `perl -e 'setpgrp(0,0); exec @ARGV' "$SHELL" -c '${JSON.stringify(process.execPath)} --watch ${JSON.stringify(script)} >/dev/null 2>&1 & echo $! > ${JSON.stringify(pidFile)}'`,
        'exit 0',
      ].join('\n'),
    );
    chmodSync(stub, 0o755);
    const previousPath = process.env.PATH;
    process.env.PATH = `${dir}:${previousPath ?? ''}`;
    let watcher = 0;
    try {
      const out = await planWorker(briefOf({}))();
      expect(out.code).toBe(0);
      watcher = Number(readFileSync(pidFile, 'utf8'));
      expect(watcher).toBeGreaterThan(0);
      const deadline = Date.now() + slow(8_000);
      while (Date.now() < deadline && alive(watcher))
        await new Promise(r => setTimeout(r, 100));
      expect(alive(watcher)).toBe(false);
    } finally {
      process.env.PATH = previousPath;
      if (watcher && alive(watcher)) process.kill(watcher, 'SIGTERM'); // takes its child along
      rmSync(dir, { force: true, recursive: true });
    }
  }, slow(25_000));

  it('stops one a backend started from a shell inside the worker’s own process group', async () => {
    // A backend that does not give each tool shell a group of its own: the shell, and what it
    // backgrounds, stay in the worker's group after the worker has exited.
    const dir = mkdtempSync(join(tmpdir(), 'ph-leftover-'));
    const pidFile = join(dir, 'watch.pid');
    const script = join(dir, 'server.js');
    writeFileSync(script, 'setInterval(() => {}, 1000);\n');
    const stub = join(dir, 'claude');
    writeFileSync(
      stub,
      [
        '#!/bin/sh',
        'cat > /dev/null',
        // Single-quoted, so `$!` is the inner shell's.
        `"$SHELL" -c '${JSON.stringify(process.execPath)} --watch ${JSON.stringify(script)} >/dev/null 2>&1 & echo $! > ${JSON.stringify(pidFile)}'`,
        'exit 0',
      ].join('\n'),
    );
    chmodSync(stub, 0o755);
    const previousPath = process.env.PATH;
    process.env.PATH = `${dir}:${previousPath ?? ''}`;
    let watcher = 0;
    try {
      const out = await planWorker(briefOf({}))();
      expect(out.code).toBe(0);
      watcher = Number(readFileSync(pidFile, 'utf8'));
      expect(watcher).toBeGreaterThan(0);
      const deadline = Date.now() + slow(8_000);
      while (Date.now() < deadline && alive(watcher))
        await new Promise(r => setTimeout(r, 100));
      expect(alive(watcher)).toBe(false);
    } finally {
      process.env.PATH = previousPath;
      if (watcher && alive(watcher)) process.kill(watcher, 'SIGTERM'); // takes its child along
      rmSync(dir, { force: true, recursive: true });
    }
  }, slow(25_000));

  it('stops busy loops a Bash call backgrounded with nohup while the worker is still running', async () => {
    // OBSERVED 2026-11-07: a worker held 320 `nohup yes &` for hours; the run-end reap came too
    // late. Cores pinned to 1, so 3 busy loops are 3x cores. The stub stays alive until they are
    // gone (or 30 s pass) and writes which it was — the run-end reap cannot have done it.
    const dir = mkdtempSync(join(tmpdir(), 'ph-loadguard-'));
    const pids = join(dir, 'burners.pid');
    const result = join(dir, 'result');
    const stub = join(dir, 'claude');
    writeFileSync(
      stub,
      [
        '#!/bin/sh',
        'cat > /dev/null',
        `perl -e 'setpgrp(0,0); exec @ARGV' "$SHELL" -c 'for i in 1 2 3; do nohup yes >/dev/null 2>&1 & echo $! >> ${JSON.stringify(pids)}; done'`,
        'n=0',
        'while [ $n -lt 60 ]; do',
        `  left=0; for p in $(cat ${JSON.stringify(pids)}); do kill -0 $p 2>/dev/null && left=1; done`,
        `  if [ $left = 0 ]; then echo stopped > ${JSON.stringify(result)}; exit 0; fi`,
        '  sleep 0.5; n=$((n+1))',
        'done',
        `echo running > ${JSON.stringify(result)}`,
        'exit 0',
      ].join('\n'),
    );
    chmodSync(stub, 0o755);
    const previousPath = process.env.PATH;
    const previousCores = process.env.GUIDE_LOAD_GUARD_CORES;
    process.env.PATH = `${dir}:${previousPath ?? ''}`;
    process.env.GUIDE_LOAD_GUARD_CORES = '1';
    try {
      const out = await planWorker(briefOf({}))();
      expect(out.code).toBe(0);
      expect(readFileSync(result, 'utf8').trim()).toBe('stopped');
      expect(out.log.join('\n')).toMatch(/load guard/);
    } finally {
      process.env.PATH = previousPath;
      if (previousCores === undefined) delete process.env.GUIDE_LOAD_GUARD_CORES;
      else process.env.GUIDE_LOAD_GUARD_CORES = previousCores;
      for (const pid of readFileSync(pids, 'utf8').split(/\s+/).filter(Boolean).map(Number))
        if (alive(pid)) process.kill(pid, 'SIGKILL');
      rmSync(dir, { force: true, recursive: true });
    }
  }, slow(60_000));

  it('stops one that lives through the first SIGTERM', async () => {
    // MEASURED 2026-10-03: the test above failed about once in ten full suites. node's `--watch`
    // handles SIGTERM by stopping its child and exiting, but a file change just before (FSEvents
    // delivers the freshly written `server.js` late under a busy suite) leaves a 200 ms restart
    // timer its handler does not cancel: the restart spawns a new child, drops the handler's wait,
    // and the watcher runs on. Here a process swallows its first SIGTERM and exits on the second.
    const dir = mkdtempSync(join(tmpdir(), 'ph-leftover-'));
    const pidFile = join(dir, 'stubborn.pid');
    const stub = join(dir, 'claude');
    writeFileSync(
      stub,
      [
        '#!/bin/sh',
        'cat > /dev/null',
        // The pid is written once the handler is in, so the reap's first signal meets it.
        `perl -e '$SIG{TERM} = sub { exit if $n++ }; open(F, ">", $ARGV[0]); print F $$; close F; sleep 1 while 1' ${JSON.stringify(pidFile)} &`,
        `while [ ! -s ${JSON.stringify(pidFile)} ]; do sleep 0.05; done`,
        'exit 0',
      ].join('\n'),
    );
    chmodSync(stub, 0o755);
    const previousPath = process.env.PATH;
    process.env.PATH = `${dir}:${previousPath ?? ''}`;
    let stubborn = 0;
    try {
      const out = await planWorker(briefOf({}))();
      expect(out.code).toBe(0);
      stubborn = Number(readFileSync(pidFile, 'utf8'));
      expect(stubborn).toBeGreaterThan(0);
      const deadline = Date.now() + slow(8_000);
      while (Date.now() < deadline && alive(stubborn))
        await new Promise(r => setTimeout(r, 100));
      expect(alive(stubborn)).toBe(false);
    } finally {
      process.env.PATH = previousPath;
      if (stubborn && alive(stubborn)) process.kill(stubborn, 'SIGKILL'); // it swallows SIGTERM
      rmSync(dir, { force: true, recursive: true });
    }
  }, slow(25_000));
});

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

describe('a worker reaches the tracker through the guide shell command', () => {
  it('attaches no MCP server to a claude worker', async () => {
    const { args } = workerCommand(
      briefOf({ guideCliBin: '/ext/dist/guide-cli.cjs' }),
    );
    expect(args).not.toContain('--mcp-config');
  });

  it("keeps settings MCP servers and the account's claude.ai connectors out of a claude worker", async () => {
    const { args, env } = workerCommand(
      briefOf({ guideCliBin: '/ext/dist/guide-cli.cjs' }),
    );
    expect(args).toContain('--strict-mcp-config');
    expect(env).toMatchObject({ ENABLE_CLAUDEAI_MCP_SERVERS: 'false' });
  });

  it('lets an opencode worker touch paths outside its cwd, keep going past a denied call, and denies its skills', async () => {
    const { env } = workerCommand(
      briefOf({
        guideCliBin: '/ext/dist/guide-cli.cjs',
        profile: { name: 'oc', backend: 'opencode', models: [] },
      }),
    );
    expect(JSON.parse(env.OPENCODE_CONFIG_CONTENT ?? '{}')).toEqual({
      permission: { external_directory: 'allow', skill: { '*': 'deny' } },
      experimental: { continue_loop_on_deny: true },
    });
  });
});

describe('a finished run keeps how it ended after its run dir is gone', () => {
  /** A stub `claude` that notes its run dir, says `err` on stderr and exits with `code`. */
  const endingStub = (dir: string, err: string, code: number): void => {
    writeFileSync(
      join(dir, 'claude'),
      `#!/bin/sh\ncat > /dev/null\ndirname "$GUIDE_STEP_LOG" > "${join(dir, 'rundir')}"\n${err ? `echo '${err}' >&2\n` : ''}exit ${code}\n`,
    );
    chmodSync(join(dir, 'claude'), 0o755);
  };

  const runStub = async (err: string, code: number) => {
    const dir = mkdtempSync(join(tmpdir(), 'ph-ended-'));
    endingStub(dir, err, code);
    const previousPath = process.env.PATH;
    process.env.PATH = `${dir}:${previousPath ?? ''}`;
    try {
      const out = await planWorker(briefOf({}))();
      return { out, runDir: readFileSync(join(dir, 'rundir'), 'utf8').trim() };
    } finally {
      process.env.PATH = previousPath;
    }
  };

  it('a session that died says so, and a session that did nothing says that', async () => {
    // MEASURED 2026-09-28, session e142e80a: no stdout, no tracker write, run dir deleted before
    // the judge looked — the stderr that would have said why was gone with it.
    const died = await runStub('API Error: 529 Overloaded', 1);
    const idle = await runStub('', 0);
    for (const { out, runDir } of [died, idle]) {
      expect(existsSync(runDir)).toBe(false);
      expect(out.footprint).toBe('silent');
      expect(out.stdoutTail).toBe('');
    }
    expect(died.out.stderrTail).toContain('API Error: 529 Overloaded');
    expect(died.out.ended).toBe(
      'exited with code 1; stderr ended with:\nAPI Error: 529 Overloaded',
    );
    expect(idle.out.ended).toBe(
      'exited with code 0; nothing on stderr and nothing on stdout',
    );
  }, slow(20_000));
});
