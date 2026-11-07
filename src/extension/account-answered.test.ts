import { chmodSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { planWorker, type WorkerBrief } from './agent-runtime.ts';
import { setLogFileRoot } from './log-file.ts';
import {
  clearAllSessionLimits,
  detectSessionLimit,
  limitHold,
  limitViews,
  noteSessionLimit,
} from './session-limit.ts';
import { slow } from '../test-scale.ts';

/** One assistant turn as the claude CLI writes it into its transcript. */
const turn = (input: number) =>
  JSON.stringify({
    type: 'assistant',
    message: { role: 'assistant', usage: { input_tokens: input, output_tokens: 1 } },
  });

const work = { name: 'claude:work', backend: 'claude', models: [] };

/** Runs an opus worker on `claude:work` through a stub `claude` that writes two turns and exits. */
const runOpus = async () => {
  const root = mkdtempSync(join(tmpdir(), 'ph-answered-root-'));
  mkdirSync(join(root, '.guide'));
  setLogFileRoot(root);
  const transcript = join(root, 'session.jsonl');
  const bin = mkdtempSync(join(tmpdir(), 'ph-answered-bin-'));
  const stub = join(bin, 'claude');
  writeFileSync(
    stub,
    [
      '#!/bin/sh',
      'cat > /dev/null',
      'sleep 1',
      `echo '${turn(1_000)}' >> ${transcript}`,
      'sleep 3',
      `echo '${turn(2_000)}' >> ${transcript}`,
      'sleep 3',
    ].join('\n'),
  );
  chmodSync(stub, 0o755);
  const brief: WorkerBrief = {
    role: 'task',
    model: 'claude-opus-5-5',
    profile: work,
    brief: 'b',
    guideCliBin: process.execPath,
    nodeBin: process.execPath,
    projectRoot: root,
    subject: 'task:audit',
    idleMs: 120_000,
    transcript,
  };
  const previousPath = process.env.PATH;
  process.env.PATH = `${bin}:${previousPath ?? ''}`;
  try {
    return await planWorker(brief)();
  } finally {
    process.env.PATH = previousPath;
  }
};

const views = () =>
  limitViews({
    assignments: { task: { role: 'task', profile: work, model: 'claude-opus-5-5' } },
    profiles: [work],
    // Sonnet is named by a lane, so its hold is one the board would show.
    chains: [{ role: 'validate', steps: [{ profile: 'claude:work', model: 'claude-sonnet-5-5' }] }],
  });

describe('a cap recorded on an account whose worker is still getting replies', () => {
  afterEach(() => {
    clearAllSessionLimits();
    setLogFileRoot(tmpdir());
  });

  it('is cleared, so the board never says out of budget while the account runs a lane', async () => {
    // MEASURED 2026-10-01: a finished sonnet worker's prose quoted another task's opencode error.
    noteSessionLimit({
      profile: 'claude:work',
      model: 'claude-sonnet-5-5',
      limit: { kind: 'rate', raw: 'Rate limit exceeded' },
    });
    expect(views().map(v => v.profile)).toEqual(['claude:work']);

    await runOpus();

    expect(limitHold('claude:work', 'claude-sonnet-5-5')).toBeUndefined();
    expect(views()).toEqual([]);
  }, slow(30_000));

  it('keeps a weekly cap another model has of its own', async () => {
    noteSessionLimit({
      profile: 'claude:work',
      model: 'claude-fable-5-1',
      limit: detectSessionLimit("You've hit your weekly limit · resets in 3 hours")!,
    });

    await runOpus();

    expect(limitHold('claude:work', 'claude-fable-5-1')).toBeDefined();
  }, slow(30_000));
});
