import { describe, expect, it } from 'vitest';
import type { Profile } from '../shared/protocol.ts';
import { readFileSync } from 'node:fs';
import { VISION_MAX_TURNS, VISION_QUIET_MS, VISION_TOOLS, visionCommand } from './vision-runner.ts';

/**
 * The side-run's equipment, asserted: it must be able to describe (that is the whole run) and it
 * must not be able to do anything else — a look that edits the repo is a lane nobody dispatched.
 */
describe('visionCommand', () => {
  const claude = (dir?: string): Profile => ({
    name: 'claude:work',
    backend: 'claude',
    models: ['claude-opus-5'],
    ...(dir ? { configDir: dir } : {}),
  });

  it('allows reading a file and the two attachment commands, and nothing else', () => {
    expect(VISION_TOOLS).toEqual(['Read', 'Bash(guide attachment open:*)', 'Bash(guide attachment describe:*)']);
    const { args } = visionCommand(claude(), 'claude-opus-5');
    expect(args).toContain(VISION_TOOLS.join(','));
  });

  it('answers no permission prompt, because nobody is there to answer one', () => {
    const { args } = visionCommand(claude(), 'claude-opus-5');
    expect(args.join(' ')).toContain('--permission-prompts none');
  });

  it('runs as the profile account, and only when the profile names one', () => {
    expect(visionCommand(claude('/cfg/work'), 'claude-opus-5').env).toMatchObject({
      CLAUDE_CONFIG_DIR: '/cfg/work',
      ENABLE_CLAUDEAI_MCP_SERVERS: 'false',
    });
    expect(visionCommand(claude(), 'claude-opus-5').env).not.toHaveProperty('CLAUDE_CONFIG_DIR');
  });

  it('runs an opencode model through its own CLI, on the named model', () => {
    const oc: Profile = { name: 'opencode', backend: 'opencode', models: ['kimi-k2.6'] };
    expect(visionCommand(oc, 'kimi-k2.6').args).toEqual(['run', '--print-logs', '--model', 'kimi-k2.6']);
  });

  // USER RULING, 2026-09-23: the hard limits are gone. A run is bounded by turns, the way a worker
  // is (`--max-turns` is "the ONLY ceiling on a run" in `workerCommand`), never by a clock.
  it('is bounded by turns, not by seconds', () => {
    expect(visionCommand(claude(), 'claude-opus-5').args.join(' ')).toContain(
      `--max-turns ${VISION_MAX_TURNS}`,
    );
  });
});

describe('what a silent look costs, and what it does not', () => {
  const src = readFileSync(new URL('./vision-runner.ts', import.meta.url), 'utf8');

  // The distinction is the whole point: a describer reading a 12MB screenshot, retrying a rate
  // limit or writing a long transcription is WORKING, and a duration cap cannot tell that apart
  // from a wedge. Every byte it writes buys it the full window again.
  // USER RULING, 2026-09-23: the cases a timer used to answer are what the supervisor answers for a
  // worker. A describer has no task state and no transcript for a judge to rule on, so the rule it
  // keeps is the half that matters — nothing here ends a run. The window ends the WAIT.
  // USER REPORT, 2026-09-30: the one exception is a look that said it is capped — it is stopped
  // (`vision-runner-cap.test.ts` spawns one).
  it('never kills the child it stopped waiting for, unless it reported a cap', () => {
    const give = src.slice(src.indexOf('function giveUp'), src.indexOf('child.stdout?.on'));
    const capped = give.slice(give.indexOf('if (limit)'), give.indexOf('child.unref()'));
    expect(capped).toContain("child.kill('SIGTERM')");
    expect(give.replace(capped, '')).not.toContain('kill');
    expect(give).toContain('child.unref()');
    expect(give).toContain('left running');
  });

  it('tells the host when the child really exits, wait or no wait', () => {
    const close = src.slice(src.indexOf("child.on('close'"));
    expect(close.indexOf('opts.onExit?.()')).toBeLessThan(close.indexOf('if (done) return;'));
  });

  it('watches silence, and resets the watch on every byte from either pipe', () => {
    expect(src).toContain('export const VISION_QUIET_MS');
    expect(src).not.toContain('VISION_TIMEOUT_MS');
    const stdout = src.slice(src.indexOf('child.stdout?.on'), src.indexOf('child.stderr?.on'));
    const stderr = src.slice(src.indexOf('child.stderr?.on'), src.indexOf('child.on(\'error\''));
    expect(stdout).toContain('heard()');
    expect(stderr).toContain('heard()');
    expect(src).toContain('quiet = setTimeout(giveUp, quietMs)');
  });

  it('says it was silence, not slowness, when it does give up', () => {
    expect(src).toContain('has said nothing for');
    expect(src).not.toContain('did not finish within');
  });

  it('starts the watch when the prompt goes in, so a child that never speaks is still caught', () => {
    const tail = src.slice(src.indexOf('child.stdin?.end') - 40);
    expect(tail).toContain('heard();');
    expect(VISION_QUIET_MS).toBeGreaterThan(60_000);
  });
});
