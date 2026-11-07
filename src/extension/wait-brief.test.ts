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

  it('waits on a long command inside the run, because ending the turn ends the run', () => {
    expect(rule).toContain('ENDING YOUR TURN ENDS YOUR RUN');
    expect(rule).not.toContain('run_in_background');
  });

  it('starts long jobs under nohup and says runs have no time budget', () => {
    expect(rule).toContain('`nohup');
    expect(rule).toContain('plain `&` job dies with its shell');
    expect(rule).toContain('NO time budget');
  });

  it('keeps every gap between turns under the 5-min cache lifetime', () => {
    expect(rule).toContain('CACHE LIVES 5 MIN');
    expect(rule).toContain('No Bash call over 4 min');
    expect(rule).toContain('nohup <cmd> > /tmp/<name>.log 2>&1 & echo $!');
    expect(rule).toContain('timeout 240 sh -c "while kill -0 <pid> 2>/dev/null; do sleep 5; done"; tail -5 /tmp/<name>.log');
    expect(rule).toContain('ONE Bash call per slice');
    expect(rule).not.toMatch(/timeout (2[5-9]\d|[3-9]\d\d)\b/);
    expect(rule).not.toContain(String(600_000));
  });

  it('says the harness logs a growing background log, so a slice needs no progress call', () => {
    expect(rule).toContain('Harness reads that log itself');
    expect(rule).toContain('No progress log per slice');
    expect(rule).not.toContain('in same message as each slice');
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
