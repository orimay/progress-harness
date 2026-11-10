import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { beforeEach, describe, expect, it } from 'vitest';
import type { LaneStep, Profile } from '../shared/protocol.ts';
import { chainTrace, clearAllSessionLimits, pickFor } from './session-limit.ts';

/**
 * THE LANE ROW SAYS WHAT RUNS, NOT WHAT WOULD — user report, 2026-09-25: "when i toggle profile,
 * task lanes lie about what actually runs there (and show instead what would run there if it tried
 * to start now)".
 *
 * The board re-walked every lane's chain on every frame against the switches in force NOW, so
 * switching an account off moved the lane's `running` step to the stand-in while the worker spawned
 * on that account kept running. A switch moves the NEXT spawn only, so the row paints the walk the
 * lane's latest worker was started from, and walks live only for a lane that has not started one.
 */

const claude = (name: string, models: string[]): Profile => ({ name, backend: 'claude', models });

const profiles = [
  claude('claude:work', ['claude-sonnet-5']),
  claude('claude:personal', ['claude-sonnet-5']),
];
const steps: LaneStep[] = [
  { profile: 'claude:work', model: 'claude-sonnet-5' },
  { profile: 'claude:personal', model: 'claude-sonnet-5' },
];

const walk = (disabledProfiles: string[]) => ({
  role: 'task' as const,
  steps,
  profiles,
  disabledProfiles,
  signedOut: () => false,
});

const running = (trace: ReturnType<typeof chainTrace>) =>
  trace.find(step => step.state === 'running')?.profile;

beforeEach(() => {
  clearAllSessionLimits();
});

describe('a switch flipped while a worker runs', () => {
  it('moves only what the next spawn would pick', () => {
    const atSpawn = walk([]);
    expect(pickFor(atSpawn).assignment?.profile.name).toBe('claude:work');
    expect(running(chainTrace(atSpawn))).toBe('claude:work');
    // The account the worker is on is switched off mid-run: a fresh walk now names the stand-in,
    // which is exactly what the row must NOT show for the worker still running on `claude:work`.
    expect(running(chainTrace(walk(['claude:work'])))).toBe('claude:personal');
  });

  it('the walk taken at the spawn ends on the pair the spawn picked', () => {
    const atSpawn = walk(['claude:work']);
    const trace = chainTrace(atSpawn);
    expect(trace.map(s => s.state)).toEqual(['switchedOff', 'running']);
    expect(running(trace)).toBe(pickFor(atSpawn).assignment?.profile.name);
  });
});

describe('the host paints the walk its worker was started from', () => {
  const host = readFileSync(join(import.meta.dirname, 'index.ts'), 'utf8');
  const fn = (name: string) => {
    const at = host.indexOf(`function ${name}(`);
    expect(at).toBeGreaterThan(-1);
    return host.slice(at, host.indexOf('\n}\n', at));
  };

  it('traces the chain from the very inputs the pick used, at the same instant', () => {
    const body = fn('runnableFor');
    expect(body).toContain('const choice = pickFor(walk);');
    expect(body).toContain('const trace = chainTrace(walk);');
  });

  it('records it for each lane right before that lane spawns its worker', () => {
    // The task lane runs several workers at once, so each run keeps its own walk (`s.taskRuns`).
    for (const [record, spawn] of [
      ['s.runTraces.triage = picked.trace;', 'const triaged = await runWorker('],
      ['s.taskRuns.start({ assignment: runnable, taskId }, picked.trace);', 'const worked = await runWorker('],
      ['s.runTraces.validate = picked.trace;', 'const ran = await runWorker('],
    ]) {
      const recorded = host.indexOf(record);
      expect(recorded).toBeGreaterThan(-1);
      expect(host.indexOf(spawn, recorded)).toBeGreaterThan(recorded);
      expect(host.slice(recorded, host.indexOf(spawn, recorded))).not.toContain('return ');
    }
  });

  it('prefers the recorded walk while its worker runs uncapped, and walks live otherwise', () => {
    // User report, 2026-10-01: an idle lane kept painting a pre-cap walk — see `capped-lane.test.ts`.
    const body = fn('laneChainTraces');
    expect(body).toContain('agentsHere(s).filter(a => a.alive)');
    expect(body).toContain("const trace = role === 'task' ? s.taskRuns.latestTrace() : s.runTraces[role];");
    expect(body).toContain('working.has(role) ? traceStillRunning(trace) : undefined');
    expect(body).toContain('out[role] = ran ?? chainTrace({');
    expect(host).toContain('chains: laneChainTraces(s),');
  });

  it('drops the recorded walk when a spawn finds nothing runnable, so the live one says why', () => {
    const body = fn('runnableFor');
    const refused = body.indexOf('if (!choice.assignment) {');
    expect(body.slice(refused, body.indexOf('return undefined;', refused))).toContain(
      's.runTraces[lane] = undefined;',
    );
  });
});
