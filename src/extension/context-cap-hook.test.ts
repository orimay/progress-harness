import { describe, expect, it } from 'vitest';
import { WORKER_TOOLS, type WorkerBrief, workerCommand } from './agent-runtime.ts';
import { CONTEXT_HARD_CAP, CONTEXT_SOFT_CAP, contextHookReply } from './context-cap.ts';

/**
 * THE CAP NOTICE REACHES THE WORKER ON ANY TOOL CALL. MEASURED 2026-09-26: of 48 work-account
 * sessions that passed the soft cap, 8 ever saw the notice — it rode only on `guide step` replies,
 * and a worker deep in its task runs Bash, not the tracker. A PostToolUse hook, handed over in the
 * worker's `--settings`, prints what the harness wrote for it after every tool result.
 */

const briefOf = (over: Partial<WorkerBrief>): WorkerBrief => ({
  role: 'task',
  model: 'claude-sonnet-5',
  profile: { name: 'default', backend: 'claude', models: [] },
  brief: 'test brief',
  guideCliBin: process.execPath,
  nodeBin: process.execPath,
  projectRoot: process.cwd(),
  idleMs: 30_000,
  ...over,
});

const reading = (tokens: number) => ({ tokens, soft: CONTEXT_SOFT_CAP, hard: CONTEXT_HARD_CAP });

describe('the context-cap hook reply', () => {
  it('is empty under the soft cap', () => {
    expect(contextHookReply(reading(CONTEXT_SOFT_CAP - 1))).toBeUndefined();
  });

  it('past the soft cap, is PostToolUse context that says to log and hand off', () => {
    const reply = JSON.parse(contextHookReply(reading(112_400)) ?? '{}') as {
      hookSpecificOutput?: { hookEventName?: string; additionalContext?: string };
    };
    expect(reply.hookSpecificOutput?.hookEventName).toBe('PostToolUse');
    const text = reply.hookSpecificOutput?.additionalContext ?? '';
    expect(text).toContain('CONTEXT CAP');
    expect(text).toContain('112K');
    expect(text).toContain('"page":"handoff"');
  });
});

describe('a Claude worker command line', () => {
  const settingsOf = (args: string[]) =>
    JSON.parse(args[args.indexOf('--settings') + 1] ?? '{}') as {
      hooks?: { PostToolUse?: { hooks: { type: string; command: string }[] }[] };
    };

  it('runs the cap hook after every tool call', () => {
    const [hook] = settingsOf(workerCommand(briefOf({})).args).hooks?.PostToolUse?.[0]?.hooks ?? [];
    expect(hook?.type).toBe('command');
    expect(hook?.command).toContain('$GUIDE_CONTEXT_HOOK');
  });

  // MEASURED 2026-09-26, `claude -p` on sonnet, first-turn context: 28.7K by default, 17.1K with
  // the tool set narrowed. WebFetch+WebSearch add 1.4K back, and no worker called them.
  it('carries only the tools workers use, and every skill', () => {
    const { args } = workerCommand(briefOf({}));
    expect(args).not.toContain('--disable-slash-commands');
    expect(args[args.indexOf('--tools') + 1]).toBe(WORKER_TOOLS.join(','));
    expect(WORKER_TOOLS).toEqual(['Bash', 'Read', 'Edit', 'Write', 'Grep', 'Glob', 'Skill']);
  });

  it('is left alone for an opencode worker', () => {
    const { args } = workerCommand(
      briefOf({ profile: { name: 'oc', backend: 'opencode', models: [] }, model: 'x/y' }),
    );
    expect(args).not.toContain('--settings');
    expect(args).not.toContain('--tools');
  });
});
