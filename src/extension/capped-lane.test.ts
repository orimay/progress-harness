import { chmodSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { LaneStep, Profile } from '../shared/protocol.ts';
import { planWorker, type WorkerBrief } from './agent-runtime.ts';
import { claudeBackend } from './backends/claude.ts';
import {
  chainTrace,
  clearAllSessionLimits,
  limitHold,
  limitViews,
  noteSessionLimit,
  pickFor,
  traceStillRunning,
} from './session-limit.ts';
import { slow } from '../test-scale.ts';

/**
 * A CAPPED ACCOUNT RUNS NO LANE — user report, 2026-10-01: the triage lane painted claude:work
 * (claude-sonnet-5-5) "runs this" while the card above it said that pair was out of budget for 14m,
 * and the validate lane, on the same chain, ran claude:personal. "Should abort right away and get
 * picked by active agent?"
 */

const WORK: Profile = { name: 'claude:work', backend: 'claude', models: [] };
const PERSONAL: Profile = { name: 'claude:personal', backend: 'claude', models: [] };
const OC: Profile = { name: 'OC', backend: 'opencode', models: [] };
const PROFILES = [OC, WORK, PERSONAL];

/** The triage chain from the report, top to bottom. */
const TRIAGE: LaneStep[] = [
  { profile: 'OC', model: 'opencode/big-pickle' },
  { profile: 'OC', model: 'opencode/muse-spark-1.3-contributor-free' },
  { profile: 'claude:work', model: 'claude-sonnet-5-5' },
  { profile: 'claude:personal', model: 'claude-sonnet-5-5' },
];
const TASK: LaneStep[] = [
  { profile: 'claude:work', model: 'claude-opus-5-5' },
  { profile: 'claude:personal', model: 'claude-opus-5-5' },
];

const cap = (profile: string, model: string, inMs = 14 * 60_000) =>
  noteSessionLimit({
    profile,
    model,
    limit: { kind: 'rate', raw: 'Rate limit exceeded', resetsAt: Date.now() + inMs },
  });

beforeEach(clearAllSessionLimits);
afterEach(clearAllSessionLimits);

describe('a lane whose account is out of budget for its model', () => {
  it('runs the next account in its chain, and paints the capped one as capped', () => {
    cap('OC', 'opencode/big-pickle', 34 * 60_000);
    cap('OC', 'opencode/muse-spark-1.3-contributor-free', 34 * 60_000);
    cap('claude:work', 'claude-sonnet-5-5');

    const pick = pickFor({ role: 'triage', steps: TRIAGE, profiles: PROFILES });
    expect(pick.assignment?.profile.name).toBe('claude:personal');
    expect(pick.assignment?.model).toBe('claude-sonnet-5-5');

    const trace = chainTrace({ role: 'triage', steps: TRIAGE, profiles: PROFILES });
    expect(trace.map(s => `${s.profile} ${s.model} ${s.state}`)).toEqual([
      'OC opencode/big-pickle cap',
      'OC opencode/muse-spark-1.3-contributor-free cap',
      'claude:work claude-sonnet-5-5 cap',
      'claude:personal claude-sonnet-5-5 running',
    ]);
  });

  it('keeps the same account on a model that is not capped', () => {
    cap('claude:work', 'claude-sonnet-5-5');
    const trace = chainTrace({ role: 'task', steps: TASK, profiles: PROFILES });
    expect(trace).toEqual([{ profile: 'claude:work', model: 'claude-opus-5-5', state: 'running' }]);
  });

  it('drops a spawn-time walk whose running step has since been capped', () => {
    // The triage lane's last worker was spawned before the cap: its walk said claude:work runs.
    cap('OC', 'opencode/big-pickle', 34 * 60_000);
    cap('OC', 'opencode/muse-spark-1.3-contributor-free', 34 * 60_000);
    const before = chainTrace({ role: 'triage', steps: TRIAGE, profiles: PROFILES });
    expect(before.at(-1)).toEqual({
      profile: 'claude:work',
      model: 'claude-sonnet-5-5',
      state: 'running',
    });
    expect(traceStillRunning(before)).toBe(before);

    cap('claude:work', 'claude-sonnet-5-5');
    expect(traceStillRunning(before)).toBeUndefined();
    // A cap on another model of the same account leaves the walk standing.
    const task = chainTrace({ role: 'task', steps: TASK, profiles: PROFILES });
    expect(traceStillRunning(task)).toBe(task);
  });
});

describe('an opus cap on a Claude account', () => {
  /**
   * User report, 2026-10-01: the card said claude:personal was out of budget for claude-opus-5-5
   * and the task lane waited for it, while the triage and validate lanes ran claude:personal on
   * claude-sonnet-5-5. Claude Opus 5.5 and Sonnet 5.5 share one limit.
   */
  const OC_CHAIN: LaneStep[] = [
    { profile: 'OC', model: 'opencode/big-pickle' },
    { profile: 'OC', model: 'opencode/muse-spark-1.3-contributor-free' },
    { profile: 'claude:personal', model: 'claude-sonnet-5-5' },
    { profile: 'claude:work', model: 'claude-sonnet-5-5' },
  ];
  const PERSONAL_FIRST: LaneStep[] = [
    { profile: 'claude:personal', model: 'claude-opus-5-5' },
    { profile: 'claude:work', model: 'claude-opus-5-5' },
  ];
  const holdPersonal = (kind: 'rate' | 'weekly' = 'rate') =>
    noteSessionLimit({
      profile: 'claude:personal',
      model: 'claude-opus-5-5',
      limit: { kind, raw: 'Rate limit exceeded', resetsAt: Date.now() + 2 * 3_600_000 },
      capsSpanModels: claudeBackend.capsSpanModels,
    });
  const capOc = () => {
    cap('OC', 'opencode/big-pickle', 3 * 3_600_000);
    cap('OC', 'opencode/muse-spark-1.3-contributor-free', 3 * 3_600_000);
  };

  it('holds sonnet on that account too, and the lane falls through to the next entry', () => {
    capOc();
    holdPersonal();
    expect(limitHold('claude:personal', 'claude-sonnet-5-5')?.model).toBe('claude-opus-5-5');

    const pick = pickFor({ role: 'triage', steps: OC_CHAIN, profiles: PROFILES });
    expect(`${pick.assignment?.profile.name} ${pick.assignment?.model}`).toBe(
      'claude:work claude-sonnet-5-5',
    );
    const trace = chainTrace({ role: 'validate', steps: OC_CHAIN, profiles: PROFILES });
    expect(trace.map(s => `${s.profile} ${s.model} ${s.state}`)).toEqual([
      'OC opencode/big-pickle cap',
      'OC opencode/muse-spark-1.3-contributor-free cap',
      'claude:personal claude-sonnet-5-5 cap',
      'claude:work claude-sonnet-5-5 running',
    ]);
  });

  it('leaves no lane on the board running on the held account', () => {
    capOc();
    holdPersonal();
    const chains = [
      { role: 'triage' as const, steps: OC_CHAIN },
      { role: 'task' as const, steps: PERSONAL_FIRST },
      { role: 'validate' as const, steps: OC_CHAIN },
    ];
    const running = chains.map(c =>
      chainTrace({ role: c.role, steps: c.steps, profiles: PROFILES }).find(s => s.state === 'running'),
    );
    expect(running.map(s => `${s?.profile} ${s?.model}`)).toEqual([
      'claude:work claude-sonnet-5-5',
      'claude:work claude-opus-5-5',
      'claude:work claude-sonnet-5-5',
    ]);

    const views = limitViews({
      assignments: {
        triage: { role: 'triage', profile: PERSONAL, model: 'claude-sonnet-5-5' },
        task: { role: 'task', profile: PERSONAL, model: 'claude-opus-5-5' },
      },
      profiles: PROFILES,
      chains,
    });
    const personal = views.find(v => v.profile === 'claude:personal');
    expect(personal?.stopped.sort()).toEqual(['task', 'triage']);
    for (const view of views) expect(view.fallbackTo).not.toMatch(/^claude:personal/);
  });

  it('a weekly cap stays on its own model', () => {
    holdPersonal('weekly');
    expect(limitHold('claude:personal', 'claude-sonnet-5-5')).toBeUndefined();
    expect(limitHold('claude:personal', 'claude-opus-5-5')).toBeDefined();
  });
});

describe('a worker whose account+model is capped by another run', () => {
  /** A stub `claude` on PATH that lives for `sleepS` seconds and says nothing. */
  const stubClaude = (sleepS: number): string => {
    const dir = mkdtempSync(join(tmpdir(), 'ph-capped-lane-'));
    const stub = join(dir, 'claude');
    writeFileSync(stub, `#!/bin/sh\ncat > /dev/null &\nsleep ${sleepS}\nexit 0\n`);
    chmodSync(stub, 0o755);
    return dir;
  };

  const run = async (model: string, capModel: string, sleepS: number) => {
    const dir = stubClaude(sleepS);
    const previous = process.env.PATH;
    process.env.PATH = `${dir}:${previous ?? ''}`;
    try {
      const brief: WorkerBrief = {
        role: 'triage',
        model,
        profile: WORK,
        brief: 'test brief',
        guideCliBin: process.execPath,
        nodeBin: process.execPath,
        projectRoot: process.cwd(),
        idleMs: 600_000,
      };
      const out = planWorker(brief)();
      // Another lane hits the cap a second into this run.
      setTimeout(() => cap('claude:work', capModel), 1_000);
      return await out;
    } finally {
      process.env.PATH = previous;
    }
  };

  it('is stopped at once with the cap attached, and the next spawn takes the fallback', async () => {
    const out = await run('claude-sonnet-5-5', 'claude-sonnet-5-5', 120);
    // The stub would sleep two minutes; the run ends within an output poll of the cap.
    expect(out.durationMs).toBeLessThan(10_000);
    expect(out.limit?.raw).toBe('Rate limit exceeded');
    expect(out.ended).toContain('out of budget');

    const next = pickFor({ role: 'triage', steps: TRIAGE.slice(2), profiles: PROFILES });
    expect(next.assignment?.profile.name).toBe('claude:personal');
    expect(next.assignment?.model).toBe('claude-sonnet-5-5');
  }, slow(20_000));

  it('runs on when the cap is on another model of the same account', async () => {
    const out = await run('claude-opus-5-5', 'claude-sonnet-5-5', 2.5);
    expect(out.limit).toBeUndefined();
    expect(out.code).toBe(0);
    expect(out.durationMs).toBeGreaterThan(2_000);
  }, slow(20_000));
});
