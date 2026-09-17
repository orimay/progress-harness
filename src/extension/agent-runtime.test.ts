import { chmodSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { planWorker, type WorkerBrief, workerCommand } from './agent-runtime.ts';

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
