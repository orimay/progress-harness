import { chmodSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { type BackgroundReport, planWorker, type WorkerBrief } from './agent-runtime.ts';
import { slow } from '../test-scale.ts';

// A worker whose command went to the background waits on that command's output file. While the file
// grows the run is working, not wedged: the harness reads it, reports it, and does not call the judge.
// Audit, 2026-10-21: 17 commands were pushed to the background and 15 judge rulings were on workers
// waiting on a test run.

/** The claude CLI's transcript lines for a Bash call `command` and its result `answer`. */
const bash = (id: string, command: string, answer: string) => [
  JSON.stringify({
    type: 'assistant',
    timestamp: new Date().toISOString(),
    message: { role: 'assistant', content: [{ type: 'tool_use', id, name: 'Bash', input: { command } }] },
  }),
  JSON.stringify({
    type: 'user',
    timestamp: new Date().toISOString(),
    message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content: answer }] },
  }),
];

const backgrounded = (output: string) =>
  `Command running in background with ID: b1. Output is being written to: ${output}. You will be notified when it completes.`;

/**
 * Runs a stub `claude` that writes `lines` into its transcript, then for 8s either appends a line
 * to `log` every 300ms (`grows`) or sits silent. Returns how often the judge was asked, and every
 * background report the run gave.
 */
const run = async (lines: (log: string) => string[], grows: boolean) => {
  const root = mkdtempSync(join(tmpdir(), 'ph-bg-log-'));
  const transcript = join(root, 'session.jsonl');
  const log = join(root, 'suite.output');
  writeFileSync(log, '');
  const bin = mkdtempSync(join(tmpdir(), 'ph-bg-log-bin-'));
  const stub = join(bin, 'claude');
  const body = grows
    ? ['i=0', 'while [ $i -lt 26 ]; do', `  printf 'test %s of 100\\n %s%% done\\n' $i $i >> ${log}`, '  i=$((i+1))', '  sleep 0.3', 'done']
    : [`sleep ${slow(8000) / 1000}`];
  writeFileSync(
    stub,
    ['#!/bin/sh', 'cat > /dev/null', ...lines(log).map(l => `echo '${l}' >> ${transcript}`), ...body].join('\n'),
  );
  chmodSync(stub, 0o755);
  let asked = 0;
  const reports: BackgroundReport[] = [];
  const brief: WorkerBrief = {
    role: 'task',
    model: 'claude-opus-5',
    profile: { name: 'default', backend: 'claude', models: [] },
    brief: 'b',
    guideCliBin: process.execPath,
    nodeBin: process.execPath,
    projectRoot: root,
    subject: 'task:a',
    idleMs: slow(500),
    transcript,
    onSilence: () => {
      asked++;
      return { action: 'wait', reason: 'judged' };
    },
    onBackground: report => reports.push(report),
  };
  const previousPath = process.env.PATH;
  process.env.PATH = `${bin}:${previousPath ?? ''}`;
  try {
    await planWorker(brief)();
  } finally {
    process.env.PATH = previousPath;
  }
  return { asked, reports, log };
};

describe('a command the worker left running in the background', () => {
  it('is reported from its output file, and its worker is not judged while it grows', async () => {
    const { asked, reports, log } = await run(l => bash('t1', 'npm test', backgrounded(l)), true);
    expect(asked).toBe(0);
    expect(reports.length).toBeGreaterThan(0);
    expect(reports[0].path).toBe(log);
    expect(reports[0].lastLine).toMatch(/^\d+% done$/);
    expect(reports[0].percent).toBeGreaterThanOrEqual(0);
    expect(reports[0].bytes).toBeGreaterThan(0);
  }, slow(30_000));

  it('is found from a shell `&` that sends output to a file', async () => {
    const { asked, reports, log } = await run(
      l => bash('t1', `npx faketest run > ${l} 2>&1 & echo $!`, '4242'),
      true,
    );
    expect(asked).toBe(0);
    expect(reports[0]?.path).toBe(log);
  }, slow(30_000));

  it('does not spare a worker whose background output stopped growing', async () => {
    const { asked, reports } = await run(l => bash('t1', 'npm test', backgrounded(l)), false);
    expect(asked).toBeGreaterThan(0);
    expect(reports).toEqual([]);
  }, slow(30_000));

  it('a foreground redirect with no `&` is not taken for a background job', async () => {
    const { reports } = await run(l => bash('t1', `npm test > ${l} 2>&1 && echo done`, 'done'), true);
    expect(reports).toEqual([]);
  }, slow(30_000));
});
