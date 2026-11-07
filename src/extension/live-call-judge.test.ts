import { chmodSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { planWorker, type WorkerBrief } from './agent-runtime.ts';
import { slow } from '../test-scale.ts';

// A worker inside a foreground command is not silent: it waits on the command, and Bash caps that
// at 10 minutes. Judging it there spent a supervisor run on every full-length test run (audit,
// 2026-10-21: all 15 judge rulings in 10 hours were on workers inside their own test command).

const BASH_CAP_MS = 600_000;

/** The claude CLI's transcript line for a tool call made at `at`. */
const call = (id: string, at: number) =>
  JSON.stringify({
    type: 'assistant',
    timestamp: new Date(at).toISOString(),
    message: {
      role: 'assistant',
      content: [{ type: 'tool_use', id, name: 'Bash', input: { command: 'npm test', timeout: BASH_CAP_MS } }],
    },
  });

/** The transcript line for that call's result. */
const result = (id: string) =>
  JSON.stringify({
    type: 'user',
    timestamp: new Date().toISOString(),
    message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content: 'ok' }] },
  });

/** Runs a stub `claude` that writes `lines` into its transcript, then sits silent for 9s. Returns
 *  how many times the judge was asked. */
const judgedWhile = async (lines: () => string[]) => {
  const root = mkdtempSync(join(tmpdir(), 'ph-live-call-'));
  const transcript = join(root, 'session.jsonl');
  const bin = mkdtempSync(join(tmpdir(), 'ph-live-call-bin-'));
  const stub = join(bin, 'claude');
  writeFileSync(
    stub,
    ['#!/bin/sh', 'cat > /dev/null', ...lines().map(l => `echo '${l}' >> ${transcript}`), 'sleep 9'].join('\n'),
  );
  chmodSync(stub, 0o755);
  let asked = 0;
  const brief: WorkerBrief = {
    role: 'task',
    model: 'claude-opus-5',
    profile: { name: 'default', backend: 'claude', models: [] },
    brief: 'b',
    guideCliBin: process.execPath,
    nodeBin: process.execPath,
    projectRoot: root,
    subject: 'task:a',
    idleMs: 500,
    transcript,
    onSilence: () => {
      asked++;
      return { action: 'wait', reason: 'judged' };
    },
  };
  const previousPath = process.env.PATH;
  process.env.PATH = `${bin}:${previousPath ?? ''}`;
  try {
    await planWorker(brief)();
  } finally {
    process.env.PATH = previousPath;
  }
  return asked;
};

describe('the silence judge and a live foreground command', () => {
  it('does not judge a worker whose command started just now', async () => {
    expect(await judgedWhile(() => [call('t1', Date.now())])).toBe(0);
  }, slow(30_000));

  it('does not judge a worker whose command is one minute short of the Bash cap', async () => {
    expect(await judgedWhile(() => [call('t1', Date.now() - BASH_CAP_MS + 60_000)])).toBe(0);
  }, slow(30_000));

  it('judges a worker whose only command has returned', async () => {
    expect(await judgedWhile(() => [call('t1', Date.now()), result('t1')])).toBeGreaterThan(0);
  }, slow(30_000));

  it('judges a worker whose open command is past the Bash cap plus margin', async () => {
    expect(await judgedWhile(() => [call('t1', Date.now() - BASH_CAP_MS - 120_000)])).toBeGreaterThan(0);
  }, slow(30_000));

  it('judges a silent worker with no command at all', async () => {
    expect(await judgedWhile(() => [])).toBeGreaterThan(0);
  }, slow(30_000));

  it('a fresh call that returned does not hold for a stale one still open', async () => {
    const now = Date.now();
    expect(
      await judgedWhile(() => [call('old', now - BASH_CAP_MS - 120_000), call('t1', now), result('t1')]),
    ).toBeGreaterThan(0);
  }, slow(30_000));
});
