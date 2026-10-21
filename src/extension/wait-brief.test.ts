import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

/**
 * A TASK WORKER DEFERS INSTEAD OF WAITING. Msg 6iav0l36: workers' `sleep 60` hit Claude Code's
 * sleep guard, whose text points at Monitor (not a worker tool) and which no hook can rewrite.
 * Source-reading shape, because `harness.ts` imports `vscode`.
 */
const harness = readFileSync(join(import.meta.dirname, 'harness.ts'), 'utf8');

describe('the task worker brief says what to do instead of sleeping', () => {
  const rule = /const waitRule =([\s\S]*?);\n/.exec(harness)?.[1] ?? '';

  it('names the sleep guard refusal and sends the worker to defer', () => {
    expect(rule).toContain('Blocked: standalone sleep');
    expect(rule).toContain('ignore its Monitor hint');
    expect(rule).toContain('{"page":"defer","task":"<id>","until":"<ISO time>"');
  });

  it('runs long builds in the foreground, because ending the turn ends the run', () => {
    expect(rule).toContain('ENDING YOUR TURN ENDS YOUR RUN');
    expect(rule).toContain('Long build or test: run in FOREGROUND, Bash `timeout` 600000, never in background');
    expect(rule).not.toContain('run_in_background');
  });

  it('keeps one command under the 10-min cap, so it never auto-backgrounds', () => {
    expect(rule).toContain('wrap it in `timeout 540 <cmd>`');
    expect(rule).toContain('needs longer? split it');
    expect(rule).not.toMatch(/timeout (5[5-9]\d|[6-9]\d\d)\b/);
  });

  it('says Monitor is not a worker tool', () => {
    expect(rule).toContain('Monitor is NOT available');
  });

  it('forbids ending the turn on a background job or a promise to pick it up', () => {
    expect(rule).toContain('Never end turn with background job still running or "I will pick up when it finishes"');
  });

  it('is in the fresh and resume task briefs only', () => {
    expect(harness.match(/^\s+waitRule,$/gm)?.length).toBe(2);
  });
});

describe('the task worker brief says which processes may outlive the run', () => {
  const rule = /const keepRule =([\s\S]*?);\n/.exec(harness)?.[1] ?? '';

  it('warns every process is killed, names the keep conditions and asks confirmation', () => {
    expect(rule).toContain('EVERY PROCESS YOU START IS KILLED AT RUN END');
    expect(rule).toContain('deliberately waits on its result');
    expect(rule).toContain('no code change from other tasks can disturb it');
    expect(rule).toContain('$GUIDE_KEEP_FILE');
    expect(rule).toContain('[decision] killed at run end, ok');
  });

  it('names what may run unattended and what never', () => {
    expect(rule).toContain('ONLY what survives code changes');
    expect(rule).toContain('NEVER keep: dev server, watcher, test run, build');
  });

  it('is in the fresh and resume task briefs only', () => {
    expect(harness.match(/^\s+keepRule,$/gm)?.length).toBe(2);
  });
});
