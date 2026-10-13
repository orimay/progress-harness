import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import type { LaneChain, Profile } from '../shared/protocol.ts';

const spawns = vi.hoisted(() => [] as { args: string[]; stdin: string }[]);
const reply = vi.hoisted(() => ({ text: 'ok' }));
vi.mock('../shared/low-priority.ts', () => ({
  execFile: (_bin: string, args: string[], _opts: unknown, cb: (err: unknown, out: string) => void) => {
    const spawn = { args, stdin: '' };
    spawns.push(spawn);
    queueMicrotask(() => cb(null, reply.text));
    return { stdin: { end: (s: string) => (spawn.stdin = s) } };
  },
}));

const { builtinDescriber, describePrompt, describeRuns } = await import('./skill-tags.ts');

const claude: Profile = { name: 'claude:work', backend: 'claude', configDir: '/cfg/work', models: [] };
const oc: Profile = { name: 'opencode', backend: 'opencode', models: [] };

describe('built-in skill describer runs on the task lane', () => {
  it('spawns on the task lane model and account, not the judge lane', async () => {
    const chains: LaneChain[] = [
      { role: 'judge', steps: [{ profile: 'claude:work', model: 'claude-haiku-4-5' }] },
      { role: 'task', steps: [{ profile: 'claude:work', model: 'claude-opus-5-5' }] },
    ];
    const runs = describeRuns([claude, oc], chains);
    expect(runs).toEqual([{ configDir: '/cfg/work', model: 'claude-opus-5-5' }]);
    spawns.length = 0;
    await builtinDescriber('claude', runs)(['review']);
    expect(spawns).toHaveLength(1);
    const args = spawns[0]!.args;
    expect(args[args.indexOf('--model') + 1]).toBe('claude-opus-5-5');
  });

  it('takes task lane claude steps in order, skips switched-off steps and accounts', () => {
    const other: Profile = { ...claude, name: 'claude:other', configDir: '/cfg/other' };
    const chains: LaneChain[] = [
      { role: 'judge', steps: [{ profile: 'claude:work', model: 'claude-haiku-4-5' }] },
      {
        role: 'task',
        steps: [
          { profile: 'claude:work', model: 'claude-fable-5-1', off: true },
          { profile: 'opencode', model: 'big-pickle' },
          { profile: 'claude:other', model: 'claude-opus-5-5' },
          { profile: 'claude:work', model: 'claude-sonnet-5-5' },
        ],
      },
    ];
    expect(describeRuns([claude, other, oc], chains, ['claude:other'])).toEqual([
      { configDir: '/cfg/work', model: 'claude-sonnet-5-5' },
    ]);
  });

  it('finds no run when the task lane does not use claude, even if another lane does', () => {
    const chains: LaneChain[] = [
      { role: 'task', steps: [{ profile: 'opencode', model: 'big-pickle' }] },
      { role: 'judge', steps: [{ profile: 'claude:work', model: 'claude-haiku-4-5' }] },
    ];
    expect(describeRuns([claude, oc], chains)).toEqual([]);
    const src = readFileSync(join(__dirname, 'index.ts'), 'utf8');
    expect(src).toContain('const runs = describeRuns(loadProfiles(), loadLaneChains(), loadDisabledProfiles());');
    expect(src).toContain('...(bin && runs.length ? { describe: builtinDescriber(bin, runs) } : {}),');
  });

  it('spawns nothing when handed no runs', async () => {
    spawns.length = 0;
    await expect(builtinDescriber('claude', [])(['review'])).rejects.toThrow('no claude account');
    expect(spawns).toHaveLength(0);
  });
});

describe('built-in skill describer prompt', () => {
  it('names the wanted skills and states the output shape', () => {
    const prompt = describePrompt(['review', 'init']);
    expect(prompt).toContain('- review');
    expect(prompt).toContain('- init');
    expect(prompt).toContain('`- <name>: <description>`');
  });

  it('is what the run is sent, and its reply is read when the transcript has no listing', async () => {
    spawns.length = 0;
    reply.text = '- review: Review a pull request\n- init: Initialize a CLAUDE.md file\n';
    const run = { configDir: '/cfg/none', model: 'claude-opus-5-5' };
    expect(await builtinDescriber('claude', [run])(['review'])).toEqual({ review: 'Review a pull request' });
    expect(spawns[0]!.stdin).toBe(describePrompt(['review']));
    reply.text = 'ok';
  });
});
