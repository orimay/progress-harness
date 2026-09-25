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
    const deadline = Date.now() + 5_000;
    while (!existsSync(pidFile) && Date.now() < deadline)
      await new Promise(r => setTimeout(r, 50));
    pid = Number(readFileSync(pidFile, 'utf8'));
    stopJudges();
    expect(await ruling).toBe('rejected');
    expect(alive(pid)).toBe(false);
  } finally {
    process.env.PATH = previousPath;
    if (pid && alive(pid)) process.kill(pid, 'SIGTERM');
    rmSync(dir, { force: true, recursive: true });
  }
}, 20_000);

/**
 * A JUDGE THE HOST GAVE UP ON IS ENDED, TREE AND ALL. The give-up used to SIGTERM the direct child
 * only: whatever that child had started kept running, and a CLI that sat on the signal (opencode
 * sleeping out a 429's retry-after) kept running with it.
 */
it('a judge that times out is killed along with the processes it started', async () => {
  await withStubJudge(1_500, async (ruling, pids) => {
    expect(await ruling).toMatch(/did not answer within/);
    await until(() => !alive(pids.judge) && !alive(pids.kid), 10_000);
    expect({ judge: alive(pids.judge), kid: alive(pids.kid) }).toEqual({
      judge: false,
      kid: false,
    });
  });
}, 30_000);

/**
 * A JUDGE IS RECORDED ON DISK WHILE IT RUNS, and forgotten once it is ended. `liveJudges` dies with
 * the host; a host that crashes never reaches `stopJudges`, so the file is the only way the next
 * activation can find the judge. A record outliving its judge would name a pid the kernel may hand
 * to something else.
 */
it('a running judge is recorded on disk, and stopJudges leaves no record behind', async () => {
  await withStubJudge(60_000, async (ruling, pids) => {
    const recorded = listClaims(judgeRegistryPath()).find(c => c.pid === pids.judge);
    expect(recorded).toMatchObject({ role: 'judge', host: process.pid });
    stopJudges();
    await ruling;
    expect(listClaims(judgeRegistryPath()).some(c => c.pid === pids.judge)).toBe(false);
  });
}, 30_000);

it('a judge that times out leaves no record behind', async () => {
  await withStubJudge(1_500, async (ruling, pids) => {
    await ruling;
    await until(() => !alive(pids.judge), 10_000);
    expect(listClaims(judgeRegistryPath()).some(c => c.pid === pids.judge)).toBe(false);
  });
}, 30_000);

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
    expect(reapOrphanedJudges({ file }).map(c => c.pid)).toEqual([pid]);
    await until(() => !alive(pid), 5_000);
    expect(alive(pid)).toBe(false);
    expect(listClaims(file)).toEqual([]);
  } finally {
    if (alive(pid)) process.kill(-pid, 'SIGKILL');
    rmSync(dir, { force: true, recursive: true });
  }
}, 20_000);

it('stopJudges ends a judge that ignores SIGTERM, and what it started', async () => {
  await withStubJudge(60_000, async (ruling, pids) => {
    stopJudges();
    expect(await ruling).not.toBe('answered');
    await until(() => !alive(pids.judge) && !alive(pids.kid), 10_000);
    expect({ judge: alive(pids.judge), kid: alive(pids.kid) }).toEqual({
      judge: false,
      kid: false,
    });
  });
}, 30_000);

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
    const ruling = judgeRunner(OC, 'opencode/big-pickle', { timeoutMs })(
      'rule on this',
    ).then(
      () => 'answered',
      (e: unknown) => (e instanceof Error ? e.message : String(e)),
    );
    await until(() => existsSync(pidFile) && existsSync(kidFile), 5_000);
    pids.judge = Number(readFileSync(pidFile, 'utf8'));
    pids.kid = Number(readFileSync(kidFile, 'utf8'));
    await test(ruling, pids);
  } finally {
    process.env.PATH = previousPath;
    for (const pid of [pids.judge, pids.kid])
      if (pid && alive(pid)) process.kill(pid, 'SIGKILL');
    rmSync(dir, { force: true, recursive: true });
  }
}

async function until(done: () => boolean, ms: number): Promise<void> {
  const deadline = Date.now() + ms;
  while (!done() && Date.now() < deadline)
    await new Promise(r => setTimeout(r, 50));
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}
