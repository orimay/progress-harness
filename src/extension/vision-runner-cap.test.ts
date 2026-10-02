import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Profile } from '../shared/protocol.ts';

/**
 * USER REPORT, 2026-09-30: an `opencode run` look (pid 95149) logged `Rate limit exceeded` and then
 * went silent for hours; nothing reaped it, and while it lived its file stayed "being looked at", so
 * the lane waiting on it never moved. A fake opencode replays that: the cap on stderr, then nothing.
 */
const fake = { script: '' };
vi.mock('./backends/index.ts', () => ({
  runCommand: () => ({ cmd: process.execPath, args: ['-e', fake.script], env: {} }),
}));

const { visionRunner } = await import('./vision-runner.ts');

/** Long enough for a node child to start and write under a loaded full-suite run. */
const QUIET_MS = 3_000;

const oc: Profile = { name: 'opencode', backend: 'opencode', models: ['muse-spark'] };

const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

/** Runs one look over the fake, resolving with how it ended and the child's pid. */
async function look(script: string, quietMs: number) {
  fake.script = script;
  let exited!: () => void;
  const exit = new Promise<void>(r => (exited = r));
  const run = visionRunner({
    profile: oc,
    model: 'muse-spark',
    projectRoot: process.cwd(),
    guideCliBin: '/nonexistent',
    nodeBin: process.execPath,
    quietMs,
    onExit: () => exited(),
  })('describe it');
  const err = await run.then(
    () => undefined,
    (e: Error) => e,
  );
  return { err, exit };
}

// The fake writes its pid to a file so the test can see whether the harness ended it, then hangs.
const pidOf = (script: string) => `${script};setInterval(()=>{},1000)`;

describe('a capped look that goes silent', () => {
  const pids: number[] = [];
  afterEach(() => {
    for (const pid of pids.splice(0)) if (alive(pid)) process.kill(pid, 'SIGKILL');
  });

  it('is killed once the quiet window runs out, and its file is let go', async () => {
    const pidFile = `${process.env.TMPDIR ?? '/tmp'}/vision-cap-${process.pid}.pid`;
    const script = pidOf(
      `require('fs').writeFileSync(${JSON.stringify(pidFile)},String(process.pid));` +
        `process.stderr.write('level=ERROR message="stream error" error.error="AI_APICallError: Rate limit exceeded. Please try again later."\\n')`,
    );
    const started = Date.now();
    const { err, exit } = await look(script, QUIET_MS);
    const pid = Number((await import('node:fs')).readFileSync(pidFile, 'utf8'));
    pids.push(pid);
    expect(Date.now() - started).toBeGreaterThanOrEqual(QUIET_MS);
    expect(err?.message).toContain('ran out of budget');
    expect(err?.message).toContain('Rate limit exceeded');
    expect(err?.message).toContain('stopped it');
    // `onExit` is what clears `visionLooking` in the host — the lane's next dispatch moves on.
    await exit;
    expect(alive(pid)).toBe(false);
  });

  it('a silent look with no cap is still left running', async () => {
    const pidFile = `${process.env.TMPDIR ?? '/tmp'}/vision-nocap-${process.pid}.pid`;
    const script = pidOf(`require('fs').writeFileSync(${JSON.stringify(pidFile)},String(process.pid))`);
    const { err } = await look(script, QUIET_MS);
    const pid = Number((await import('node:fs')).readFileSync(pidFile, 'utf8'));
    pids.push(pid);
    expect(err?.message).toContain('left running');
    expect(alive(pid)).toBe(true);
  });

  it('a cap in the model answer on stdout is not a cap', async () => {
    const pidFile = `${process.env.TMPDIR ?? '/tmp'}/vision-stdout-${process.pid}.pid`;
    const script = pidOf(
      `require('fs').writeFileSync(${JSON.stringify(pidFile)},String(process.pid));` +
        `process.stdout.write('The screenshot shows: Rate limit exceeded\\n')`,
    );
    const { err } = await look(script, QUIET_MS);
    const pid = Number((await import('node:fs')).readFileSync(pidFile, 'utf8'));
    pids.push(pid);
    expect(err?.message).toContain('left running');
    expect(alive(pid)).toBe(true);
  });
});
