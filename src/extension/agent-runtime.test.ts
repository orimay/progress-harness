import { chmodSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  footprintOf,
  parseStepBlocks,
  planWorker,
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
  timeoutMs: 30_000,
  ...over,
});

describe('worker command carries the chosen effort level', () => {
  it('passes a claude effort level as --effort, right after --model', () => {
    const { cmd, args } = workerCommand(briefOf({ effort: 'xhigh' }));
    expect(cmd).toBe('claude');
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
    expect(args.slice(0, 3)).toEqual(['run', '--model', 'opencode-go/glm-5.3']);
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
