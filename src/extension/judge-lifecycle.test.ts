import {
  chmodSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawn } from 'node:child_process';
import { expect, it } from 'vitest';
import type { Profile } from '../shared/protocol.ts';
import { judgeRunner, reapOrphanedJudges, stopJudges } from './supervisor.ts';
import { judgeRegistryPath, listClaims, type WorkerClaim } from './worker-registry.ts';
import { slow } from '../test-scale.ts';

/**
 * A JUDGE DOES NOT OUTLIVE THE HOST THAT ASKED IT. MEASURED 2026-09-25: five `opencode run` judges
 * were in flight when the window reloaded, and each was still running 6–11 h later, re-parented to
 * launchd. `deactivate` calls `stopJudges`; this is that call against a judge that would otherwise
 * sit out its whole timeout.
 */
it('stopJudges ends a judge that is still thinking', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'ph-judge-stop-'));
  const pidFile = join(dir, 'judge.pid');
  const stub = join(dir, 'opencode');
  writeFileSync(
    stub,
    [
      '#!/bin/sh',
      'cat > /dev/null',
      `echo $$ > ${JSON.stringify(pidFile)}`,
      'exec sleep 120',
    ].join('\n'),
  );
  chmodSync(stub, 0o755);
  const previousPath = process.env.PATH;
  process.env.PATH = `${dir}:${previousPath ?? ''}`;
  const OC: Profile = { name: 'OC', backend: 'opencode', models: [] };
  let pid = 0;
  try {
    const ruling = judgeRunner(OC, 'opencode/big-pickle', {
      timeoutMs: 60_000,
    })('rule on this').then(
      () => 'answered',
      () => 'rejected',
    );
    await until(() => pidIn(pidFile) > 0, 5_000);
    pid = pidIn(pidFile);
    await stopJudges();
    expect(await ruling).toBe('rejected');
    await until(() => !alive(pid), 10_000);
    expect(alive(pid)).toBe(false);
  } finally {
    process.env.PATH = previousPath;
    if (pid && alive(pid)) process.kill(pid, 'SIGTERM');
    rmSync(dir, { force: true, recursive: true });
  }
}, slow(20_000));

/** How long the timeout tests give the stub. MEASURED 2026-09-30: with 1.5s, full-suite load (and 30
 *  `yes` on 10 cores) failed these tests with `{ judge: true, kid: true }` although nothing outlived
 *  its kill. The timeout's clock starts at `spawn`; `/bin/sh` had not yet reached its `trap` or
 *  written either pid when the SIGTERM came, so it died, the pid wait gave up, and the test polled
 *  `alive(0)` — always true. Now it matches that 5s wait, and `withStubJudge` fails a stub that was
 *  not set up before its ruling as exactly that. */
const STUB_TIMEOUT_MS = slow(5_000);

/**
 * A JUDGE THE HOST GAVE UP ON IS ENDED, TREE AND ALL. The give-up used to SIGTERM the direct child
 * only: whatever that child had started kept running, and a CLI that sat on the signal (opencode
 * sleeping out a 429's retry-after) kept running with it.
 */
it('a judge that times out is killed along with the processes it started', async () => {
  await withStubJudge(STUB_TIMEOUT_MS, async (ruling, pids) => {
    expect(await ruling).toMatch(/did not answer within/);
    await until(() => !alive(pids.judge) && !alive(pids.kid), 10_000);
    expect({ judge: alive(pids.judge), kid: alive(pids.kid) }).toEqual({
      judge: false,
      kid: false,
    });
  });
}, slow(30_000));

/**
 * A JUDGE IS RECORDED ON DISK WHILE IT RUNS, and forgotten once it is ended. `liveJudges` dies with
 * the host; a host that crashes never reaches `stopJudges`, so the file is the only way the next
 * activation can find the judge. A record outliving its judge would name a pid the kernel may hand
 * to something else.
 */
it('a running judge is recorded on disk, and stopJudges leaves no record behind', async () => {
  await withStubJudge(60_000, async (ruling, pids) => {
    // The record is written beside the spawn, not before it: a loaded machine can run the stub first.
    let recorded: WorkerClaim | undefined;
    const deadline = Date.now() + slow(10_000);
    while (!recorded && Date.now() < deadline) {
      recorded = (await listClaims(judgeRegistryPath())).find(c => c.pid === pids.judge);
      if (!recorded) await new Promise(r => setTimeout(r, 50));
    }
    expect(recorded).toMatchObject({ role: 'judge', host: process.pid });
    await stopJudges();
    await ruling;
    expect((await listClaims(judgeRegistryPath())).some(c => c.pid === pids.judge)).toBe(false);
  });
}, slow(30_000));

it('a judge that times out leaves no record behind', async () => {
  await withStubJudge(STUB_TIMEOUT_MS, async (ruling, pids) => {
    await ruling;
    await until(() => !alive(pids.judge), 10_000);
    expect((await listClaims(judgeRegistryPath())).some(c => c.pid === pids.judge)).toBe(false);
  });
}, slow(30_000));

/**
 * A JUDGE WHOSE HOST DIED WITHOUT `deactivate` IS KILLED ON THE NEXT ACTIVATION. The record names a
 * host pid that no longer runs and an instance that is not this one — what a crashed or force-quit
 * window leaves — and the process it names is real, in its own group, and ignores SIGTERM.
 */
it('reapOrphanedJudges kills a judge a dead host left running, and forgets it', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'ph-judge-reap-'));
  const file = join(dir, 'judges.json');
  const orphan = spawn('/bin/sh', ['-c', 'trap "" TERM; sleep 120 & wait'], {
    detached: true,
    stdio: 'ignore',
  });
  const pid = orphan.pid!;
  const deadHost = spawn('true');
  await new Promise(r => deadHost.on('exit', r));
  try {
    const claim: WorkerClaim = {
      instance: 'h-a-window-that-crashed',
      host: deadHost.pid!,
      pid,
      role: 'judge',
      command: '/bin/sh',
      startedAt: new Date().toISOString(),
    };
    writeFileSync(file, JSON.stringify([claim]));
    expect((await reapOrphanedJudges({ file })).map(c => c.pid)).toEqual([pid]);
    await until(() => !alive(pid), 5_000);
    expect(alive(pid)).toBe(false);
    // The entry outlives the signal until a sweep finds the pid gone — see `WorkerClaim.stoppedAt`.
    await reapOrphanedJudges({ file });
    expect(await listClaims(file)).toEqual([]);
  } finally {
    if (alive(pid)) process.kill(-pid, 'SIGKILL');
    rmSync(dir, { force: true, recursive: true });
  }
}, slow(20_000));

it('stopJudges ends a judge that ignores SIGTERM, and what it started', async () => {
  await withStubJudge(60_000, async (ruling, pids) => {
    await stopJudges();
    expect(await ruling).not.toBe('answered');
    await until(() => !alive(pids.judge) && !alive(pids.kid), 10_000);
    expect({ judge: alive(pids.judge), kid: alive(pids.kid) }).toEqual({
      judge: false,
      kid: false,
    });
  });
}, slow(30_000));

/** Put a stub `opencode` first on PATH that ignores SIGTERM and starts a child of its own, start
 *  a judge on it, and hand the test the ruling (`answered` or the rejection's message) and both
 *  pids. */
async function withStubJudge(
  timeoutMs: number,
  test: (
    ruling: Promise<string>,
    pids: { judge: number; kid: number },
  ) => Promise<void>,
): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), 'ph-judge-tree-'));
  const pidFile = join(dir, 'judge.pid');
  const kidFile = join(dir, 'kid.pid');
  const stub = join(dir, 'opencode');
  writeFileSync(
    stub,
    [
      '#!/bin/sh',
      'cat > /dev/null',
      `KID=${JSON.stringify(kidFile)}`,
      `echo $$ > ${JSON.stringify(pidFile)}`,
      'trap "" TERM',
      'sleep 120 &',
      'echo $! > "$KID"',
      'wait',
    ].join('\n'),
  );
  chmodSync(stub, 0o755);
  const previousPath = process.env.PATH;
  process.env.PATH = `${dir}:${previousPath ?? ''}`;
  const OC: Profile = { name: 'OC', backend: 'opencode', models: [] };
  const pids = { judge: 0, kid: 0 };
  try {
    let settled = false;
    const ruling = judgeRunner(OC, 'opencode/big-pickle', { timeoutMs })(
      'rule on this',
    ).then(
      () => 'answered',
      (e: unknown) => (e instanceof Error ? e.message : String(e)),
    ).finally(() => (settled = true));
    await until(() => pidIn(pidFile) > 0 && pidIn(kidFile) > 0, 5_000);
    pids.judge = pidIn(pidFile);
    pids.kid = pidIn(kidFile);
    // Without both pids the test would ask about `alive(0)` — see `pidIn`.
    expect({ judge: pids.judge > 0, kid: pids.kid > 0, settled }).toEqual({
      judge: true,
      kid: true,
      settled: false,
    });
    await test(ruling, pids);
  } finally {
    process.env.PATH = previousPath;
    for (const pid of [pids.judge, pids.kid])
      if (pid && alive(pid)) process.kill(pid, 'SIGKILL');
    rmSync(dir, { force: true, recursive: true });
  }
}

async function until(done: () => boolean, ms: number): Promise<void> {
  const deadline = Date.now() + slow(ms);
  while (!done() && Date.now() < deadline)
    await new Promise(r => setTimeout(r, 50));
}

/** The pid a stub wrote to `file`, or 0 while it has not. The file exists as soon as the shell opens
 *  it for `echo $$ >`, before the pid is in it, and `alive(0)` signals this test's own process
 *  group — always true. */
function pidIn(file: string): number {
  if (!existsSync(file)) return 0;
  return Number(readFileSync(file, 'utf8').trim()) || 0;
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}
