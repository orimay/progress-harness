import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import type { LaneChain, Profile } from '../shared/protocol.ts';

const spawns = vi.hoisted(() => [] as string[][]);
vi.mock('../shared/low-priority.ts', () => ({
  execFile: (_bin: string, args: string[], _opts: unknown, cb: (err: unknown, out: string) => void) => {
    spawns.push(args);
    queueMicrotask(() => cb(null, 'ok'));
    return { stdin: { end: () => {} } };
  },
}));

const { builtinDescriber, describeRuns } = await import('./skill-tags.ts');

const claude: Profile = { name: 'claude:work', backend: 'claude', configDir: '/cfg/work', models: [] };
const oc: Profile = { name: 'opencode', backend: 'opencode', models: [] };

describe('built-in skill describer follows the lanes config', () => {
  it('spawns on the model and account a lane binds, not a hardcoded one', async () => {
    const chains: LaneChain[] = [
      { role: 'task', steps: [{ profile: 'opencode', model: 'big-pickle' }] },
      { role: 'judge', steps: [{ profile: 'claude:work', model: 'claude-sonnet-5-5' }] },
    ];
    const runs = describeRuns([claude, oc], chains);
    expect(runs).toEqual([{ configDir: '/cfg/work', model: 'claude-sonnet-5-5' }]);
    spawns.length = 0;
    await builtinDescriber('claude', runs)(['review']);
    expect(spawns).toHaveLength(1);
    const args = spawns[0]!;
    expect(args[args.indexOf('--model') + 1]).toBe('claude-sonnet-5-5');
    expect(args).not.toContain('claude-haiku-4-5');
  });

  it('borrows the judge lane first, skips switched-off steps and accounts', () => {
    const other: Profile = { ...claude, name: 'claude:other', configDir: '/cfg/other' };
    const chains: LaneChain[] = [
      { role: 'task', steps: [{ profile: 'claude:work', model: 'claude-opus-5-5' }] },
      {
        role: 'judge',
        steps: [
          { profile: 'claude:work', model: 'claude-haiku-4-5', off: true },
          { profile: 'claude:other', model: 'claude-haiku-4-5' },
          { profile: 'claude:work', model: 'claude-sonnet-5-5' },
        ],
      },
    ];
    expect(describeRuns([claude, other], chains, ['claude:other'])).toEqual([
      { configDir: '/cfg/work', model: 'claude-sonnet-5-5' },
      { configDir: '/cfg/work', model: 'claude-opus-5-5' },
    ]);
  });

  it('finds no run when no lane uses claude, so the host wires no describer', () => {
    const chains: LaneChain[] = [
      { role: 'task', steps: [{ profile: 'opencode', model: 'big-pickle' }] },
      { role: 'judge', steps: [{ profile: 'opencode', model: 'big-pickle' }] },
    ];
    // A claude account that no lane names is not a reason to run.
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
