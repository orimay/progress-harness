/**
 * What these pin down is the ONE dangerous thing the reaper does — it sends signals to pids. Every
 * test below drives a real registry file and a fake process table: the rule is that a pid is
 * signalled only when it is foreign, alive, AND still running the command that was recorded.
 */
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  adoptForeignWorkers,
  aliveClaims,
  claimWorker,
  INSTANCE_ID,
  listClaims,
  processSnapshot,
  reapForeignWorkers,
  registryPath,
  releaseWorker,
  signal,
  stopAllWorkers,
  stopWorkersFor,
  strandedHolds,
  type WorkerClaim,
} from './worker-registry.ts';

let dir: string;
let file: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'ph-registry-'));
  file = join(dir, 'workers.json');
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

const foreign = (over: Partial<WorkerClaim> = {}): WorkerClaim => ({
  instance: 'h-some-other-window',
  pid: 4242,
  role: 'task',
  command: 'claude',
  startedAt: '2026-09-16T08:00:00.000Z',
  ...over,
});

const seed = (claims: WorkerClaim[]): void => {
  writeFileSync(file, JSON.stringify(claims));
};

describe('the worker registry', () => {
  it('claims a worker under THIS host token and releases it again', () => {
    claimWorker({ pid: 11, role: 'task', command: 'claude' }, file);
    expect(listClaims(file)).toMatchObject([{ pid: 11, role: 'task', instance: INSTANCE_ID }]);
    releaseWorker(11, file);
    expect(listClaims(file)).toEqual([]);
  });

  it('survives a corrupt registry rather than failing the caller', () => {
    writeFileSync(file, '{not json');
    expect(listClaims(file)).toEqual([]);
    expect(() => reapForeignWorkers({ file })).not.toThrow();
  });
});

describe('the tasks activation hands back', () => {
  it("leaves out a live host's workers — another process activating the bundle must not release their tasks", () => {
    // OBSERVED 2026-09-26 on task:t1n382qw4rmc48q44am7: its work log got `released from its
    // holder` lines while its worker and the window that spawned it were both running. The reap
    // already spared a live host's workers; the list of tasks to release did not.
    seed([foreign({ host: 999, subject: 'task:live' })]);
    expect(strandedHolds({ file, alive: () => true })).toEqual([]);
  });

  it('keeps a claim whose host is gone — whether or not its worker still runs', () => {
    seed([
      foreign({ host: 999, subject: 'task:dead-host-dead-worker' }),
      foreign({ host: 999, pid: 4343, subject: 'task:dead-host-live-worker' }),
    ]);
    expect(strandedHolds({ file, alive: pid => pid === 4343 })).toEqual([
      'task:dead-host-dead-worker',
      'task:dead-host-live-worker',
    ]);
  });

  it('keeps a claim this very process made under an earlier instance — a reload in place', () => {
    seed([foreign({ host: process.pid, subject: 'task:reloaded' })]);
    expect(strandedHolds({ file, alive: () => true })).toEqual(['task:reloaded']);
  });

  it("leaves out this host's own claims and claims holding no subject", () => {
    seed([foreign({ instance: INSTANCE_ID, subject: 'task:mine' }), foreign()]);
    expect(strandedHolds({ file, alive: () => false })).toEqual([]);
  });
});

describe('reaping workers a previous window left running', () => {
  it("leaves a live host's workers alone — another process activating the bundle is not a window closing", () => {
    // OBSERVED 2026-09-17 on task:tmmhvmhc5ply524j9wp2. The task said to run a probe that
    // activates the built bundle against a throwaway root; that activation minted its own
    // INSTANCE_ID, read every claim of the RUNNING window as an orphan, and SIGTERMed the worker
    // that had just started it. Thirty workers killed themselves doing what their task said, and
    // the registry was emptied under the live host each time. A foreign instance whose HOST is
    // still running is somebody else's live work — including the other VS Code window's.
    seed([foreign({ host: 999 })]);
    const killed: number[] = [];
    const reaped = reapForeignWorkers({
      file,
      alive: () => true,
      commandOf: () => '/opt/homebrew/bin/claude -p --model opus',
      terminate: pid => (killed.push(pid), true),
    });
    expect(reaped.signalled).toEqual([]);
    expect(killed).toEqual([]);
    // And it is still ON THE REGISTER: the live host must not lose track of its own worker.
    expect(JSON.parse(readFileSync(file, 'utf8'))).toHaveLength(1);
  });

  it('still reaps a worker this very process claimed under an earlier instance — a reload in place', () => {
    // Same pid, different token: the host that spawned it is gone even though its process is not.
    seed([foreign({ host: process.pid })]);
    const killed: number[] = [];
    const reaped = reapForeignWorkers({
      file,
      alive: () => true,
      commandOf: () => '/opt/homebrew/bin/claude -p --model opus',
      terminate: pid => (killed.push(pid), true),
    });
    expect(reaped.signalled).toHaveLength(1);
    expect(killed).toEqual([4242]);
  });

  it('terminates a live foreign worker and forgets it once it has exited', () => {
    seed([foreign({ subject: 'task:abc' })]);
    const killed: number[] = [];
    const { signalled, released } = reapForeignWorkers({
      file,
      alive: pid => !killed.includes(pid),
      commandOf: () => '/opt/homebrew/bin/claude -p --model opus',
      terminate: pid => (killed.push(pid), true),
    });
    expect(killed).toEqual([4242]);
    expect(signalled).toMatchObject([{ pid: 4242 }]);
    expect(released).toMatchObject([{ pid: 4242, subject: 'task:abc' }]);
    expect(listClaims(file)).toEqual([]);
  });

  it('KEEPS a signalled worker that is still running, and hands back no release for it', () => {
    // A worker winding down after SIGTERM is still writing work-log lines and may still be editing
    // the checkout. Dropping its entry the moment the signal lands let its task be served again
    // while it ran; kept, `aliveClaims` and the task lane's live-worker guard still see it.
    seed([foreign({ subject: 'task:abc' })]);
    const { signalled, released } = reapForeignWorkers({
      file,
      alive: () => true,
      commandOf: () => 'claude -p',
      terminate: () => true,
    });
    expect(signalled).toMatchObject([{ pid: 4242 }]);
    expect(released).toEqual([]);
    expect(listClaims(file)).toMatchObject([{ pid: 4242, subject: 'task:abc' }]);
    expect(listClaims(file)[0].stoppedAt).toBeDefined();
  });

  it('hands the release back on the sweep that finds the signalled pid gone', () => {
    seed([foreign({ subject: 'task:abc' })]);
    const probe = { file, commandOf: () => 'claude -p', terminate: () => true };
    reapForeignWorkers({ ...probe, alive: () => true });
    const { signalled, released } = reapForeignWorkers({ ...probe, alive: () => false });
    expect(signalled).toEqual([]);
    expect(released).toMatchObject([{ pid: 4242, subject: 'task:abc' }]);
    expect(listClaims(file)).toEqual([]);
  });

  it('NEVER touches a worker this host owns — that one is still being awaited', () => {
    claimWorker({ pid: 77, role: 'triage', command: 'claude' }, file);
    const killed: number[] = [];
    reapForeignWorkers({
      file,
      alive: () => true,
      commandOf: () => 'claude -p',
      terminate: pid => (killed.push(pid), true),
    });
    expect(killed).toEqual([]);
    expect(listClaims(file)).toMatchObject([{ pid: 77 }]);
  });

  it('NEVER signals a recycled pid that is no longer the worker we recorded', () => {
    seed([foreign({ command: 'claude' })]);
    const killed: number[] = [];
    reapForeignWorkers({
      file,
      alive: () => true,
      commandOf: () => '/usr/sbin/cupsd -l', // the pid came back as something else entirely
      terminate: pid => (killed.push(pid), true),
    });
    expect(killed).toEqual([]);
  });

  it('matches the recorded command by its base name, however it was resolved at spawn', () => {
    seed([foreign({ command: '/opt/homebrew/bin/opencode' })]);
    const killed: number[] = [];
    reapForeignWorkers({
      file,
      alive: () => true,
      commandOf: () => 'opencode run --model anthropic/claude-opus-4',
      terminate: pid => (killed.push(pid), true),
    });
    expect(killed).toEqual([4242]);
  });

  it('drops an entry whose process is already gone, silently and without a signal', () => {
    seed([foreign()]);
    const killed: number[] = [];
    const reaped = reapForeignWorkers({
      file,
      alive: () => false,
      commandOf: () => undefined,
      terminate: pid => (killed.push(pid), true),
    });
    expect(killed).toEqual([]);
    expect(reaped).toEqual({ signalled: [], released: [] });
    expect(listClaims(file)).toEqual([]);
  });

  it('leaves a worker that refused the signal out of this host’s registry', () => {
    seed([foreign()]);
    const reaped = reapForeignWorkers({
      file,
      alive: () => true,
      commandOf: () => 'claude -p',
      terminate: () => false,
    });
    expect(reaped).toEqual({ signalled: [], released: [] });
    expect(listClaims(file)).toEqual([]);
  });

  it('writes the registry where a process that has already died can still be read from', () => {
    // The path matters: extension state dies with the host, and the whole point is to find entries
    // written by a host that is gone.
    expect(registryPath()).toContain('progress-harness');
    expect(registryPath().endsWith('workers.json')).toBe(true);
  });
});

describe('stopping every worker on request', () => {
  it('signals this host’s own workers too — that is what pause does NOT do', () => {
    claimWorker({ pid: 77, role: 'task', command: 'claude', subject: 'abc123' }, file);
    const killed: number[] = [];
    const stopped = stopAllWorkers({
      file,
      alive: () => true,
      commandOf: () => 'claude -p --model opus',
      terminate: pid => (killed.push(pid), true),
    });
    expect(killed).toEqual([77]);
    expect(stopped).toMatchObject([{ pid: 77, subject: 'abc123' }]);
    // Still running after the signal, so still registered: the caller polls `aliveClaims` for the
    // moment the machine is actually quiet.
    expect(listClaims(file)).toMatchObject([{ pid: 77, subject: 'abc123' }]);
  });

  it('forgets a stopped worker once its pid is gone', () => {
    claimWorker({ pid: 77, role: 'task', command: 'claude', subject: 'abc123' }, file);
    const killed: number[] = [];
    stopAllWorkers({
      file,
      alive: pid => !killed.includes(pid),
      commandOf: () => 'claude -p',
      terminate: pid => (killed.push(pid), true),
    });
    expect(listClaims(file)).toEqual([]);
  });

  it('still refuses a pid that came back as some other program', () => {
    seed([foreign()]);
    const killed: number[] = [];
    expect(
      stopAllWorkers({
        file,
        alive: () => true,
        commandOf: () => '/usr/sbin/cupsd -l',
        terminate: pid => (killed.push(pid), true),
      }),
    ).toEqual([]);
    expect(killed).toEqual([]);
  });

  it('KEEPS a worker that refused the signal — it is still running and still ours', () => {
    seed([foreign()]);
    const stopped = stopAllWorkers({
      file,
      alive: () => true,
      commandOf: () => 'claude -p',
      terminate: () => false,
    });
    expect(stopped).toEqual([]);
    // Unlike the reap, this entry must survive: the caller polls `aliveClaims` to find out whether
    // the machine actually went quiet, and forgetting the worker would make it answer "yes".
    expect(listClaims(file)).toMatchObject([{ pid: 4242 }]);
  });
});

describe('“are they gone yet?”', () => {
  it('counts only the entries whose process is alive and still the recorded command', () => {
    seed([foreign({ pid: 1 }), foreign({ pid: 2 }), foreign({ pid: 3 })]);
    const live = aliveClaims({
      file,
      alive: pid => pid !== 2, // 2 exited
      commandOf: pid => (pid === 3 ? '/usr/sbin/cupsd' : 'claude -p'), // 3 is a recycled pid
    });
    expect(live.map(c => c.pid)).toEqual([1]);
  });

  it('reads without changing anything — polling must not evict entries', () => {
    seed([foreign()]);
    aliveClaims({ file, alive: () => false, commandOf: () => undefined });
    expect(listClaims(file)).toHaveLength(1);
  });
});

describe('the process snapshot activation sweeps on', () => {
  it('reads the listed pids from one ps, and asks about a pid listed later on its own', async () => {
    // 99999 is past the highest pid macOS hands out, so it never runs.
    seed([foreign({ pid: process.pid, host: 99_999 })]);
    const snap = await processSnapshot([file]);
    expect(snap.alive?.(process.pid)).toBe(true);
    expect(snap.commandOf?.(process.pid)).toContain('node');
    expect(snap.alive?.(99_999)).toBe(false);
    // Not in the ps that ran: answered live, so the parent of this test reads as running.
    expect(snap.alive?.(process.ppid)).toBe(true);
  });

  it('asks each pid on its own when the one ps times out, never reading a live pid as gone', async () => {
    seed([foreign({ pid: process.pid, host: 99_999 })]);
    // What execFile rejects with when its timeout kills `ps`: no numeric exit code, no output.
    const timedOut = Object.assign(new Error('ps timed out'), { killed: true, code: null, stdout: '' });
    const snap = await processSnapshot([file], () => Promise.reject(timedOut));
    expect(snap.alive?.(process.pid)).toBe(true);
    expect(snap.alive?.(99_999)).toBe(false);
  });

  it('still reads a listed pid as gone when ps exits non-zero for it', async () => {
    seed([foreign({ pid: process.pid, host: 99_999 })]);
    const goneOne = Object.assign(new Error('exit 1'), {
      code: 1,
      stdout: `${process.pid} node test\n`,
    });
    const snap = await processSnapshot([file], () => Promise.reject(goneOne));
    expect(snap.commandOf?.(process.pid)).toBe('node test');
    expect(snap.alive?.(99_999)).toBe(false);
  });
});

describe('the signal the reaper sends', () => {
  /** Catch the pid argument instead of signalling anything on the machine running the tests. */
  const killSpy = () => vi.spyOn(process, 'kill').mockImplementation(() => true);
  // Restore between cases: a second `vi.spyOn` on a method that is already spied hands back the
  // SAME spy under vitest 4, so without this each case reads the previous one's call history and
  // "was kill called with -4242?" answers for a test that ran earlier.
  afterEach(() => vi.restoreAllMocks());

  it('signals the whole GROUP when the pid still leads its own group', () => {
    const kill = killSpy();
    expect(signal(4242, () => 4242)).toBe(true);
    expect(kill).toHaveBeenCalledWith(-4242, 'SIGTERM');
  });

  it('signals ONLY the process when the pid does not lead its group', () => {
    // The pid belongs to the extension host's group (a worker spawned without `detached`, or a
    // recycled pid). `kill(-pid)` there is a signal to somebody else's group — the editor's.
    const kill = killSpy();
    expect(signal(4242, () => 44325)).toBe(true);
    expect(kill).toHaveBeenCalledWith(4242, 'SIGTERM');
    expect(kill).not.toHaveBeenCalledWith(-4242, 'SIGTERM');
  });

  it('never falls back to the group form when the single-process signal fails', () => {
    const kill = vi.spyOn(process, 'kill').mockImplementation(() => {
      throw new Error('ESRCH');
    });
    // Gone (no group reading) — the failure means the process is not there, never a reason to
    // widen the blast radius to a group this pid does not lead.
    expect(signal(4242, () => undefined)).toBe(false);
    expect(kill).toHaveBeenCalledTimes(1);
    expect(kill).toHaveBeenCalledWith(4242, 'SIGTERM');
  });

  it('is SIGTERM only — nothing in this module may SIGKILL a worker mid-write', () => {
    const src = readFileSync(join(__dirname, 'worker-registry.ts'), 'utf8');
    // The prose says the word (it explains why), so what is banned is SIGKILL as a signal ARGUMENT.
    expect(src).not.toMatch(/'SIGKILL'|"SIGKILL"/);
    expect(src).toContain("'SIGTERM'");
  });
});

describe('stopping the workers on ONE task', () => {
  it('signals only the claims for that subject, this host’s own included', () => {
    claimWorker({ pid: 21, role: 'task', command: 'claude', subject: 'task:abc' }, file);
    claimWorker({ pid: 22, role: 'triage', command: 'claude', subject: 'msg:xyz' }, file);
    const killed: number[] = [];
    const stopped = stopWorkersFor('task:abc', undefined, {
      file,
      alive: () => true,
      commandOf: () => 'claude -p --model opus',
      terminate: pid => (killed.push(pid), true),
    });
    expect(killed).toEqual([21]);
    expect(stopped).toMatchObject([{ pid: 21, subject: 'task:abc' }]);
    // The other lane's worker is untouched AND still registered; the signalled one is kept while
    // it is still running.
    expect(listClaims(file)).toMatchObject([
      { pid: 21, subject: 'task:abc' },
      { pid: 22, subject: 'msg:xyz' },
    ]);
  });

  it('keeps the stopped worker on its task until the pid is gone, then forgets it', () => {
    claimWorker({ pid: 21, role: 'task', command: 'claude', subject: 'task:abc' }, file);
    const probe = { file, commandOf: () => 'claude -p', terminate: () => true };
    stopWorkersFor('task:abc', 'task', { ...probe, alive: () => true });
    expect(aliveClaims({ ...probe, alive: () => true })).toMatchObject([
      { pid: 21, subject: 'task:abc', role: 'task' },
    ]);
    stopWorkersFor('task:abc', 'task', { ...probe, alive: () => false });
    expect(listClaims(file)).toEqual([]);
  });

  it('signals only the lane whose role is named — two lanes can hold one task id', () => {
    // OBSERVED 2026-09-17 on task:tmmhvmhc5ply524j9wp2. The validate lane held a stale id for a
    // task that had been sent back and was being WORKED again; each of its `enforceClaim` passes
    // SIGTERMed everything on that subject, the live task worker included, and the task lane then
    // read three signalled workers as a spin and held the task.
    claimWorker({ pid: 51, role: 'task', command: 'claude', subject: 'task:abc' }, file);
    claimWorker({ pid: 52, role: 'validate', command: 'claude', subject: 'task:abc' }, file);
    const killed: number[] = [];
    const stopped = stopWorkersFor('task:abc', 'validate', {
      file,
      alive: () => true,
      commandOf: () => 'claude -p',
      terminate: pid => (killed.push(pid), true),
    });
    expect(killed).toEqual([52]);
    expect(stopped).toMatchObject([{ pid: 52, role: 'validate' }]);
    // The task worker is untouched AND still registered — its own lane decides when it stops.
    expect(listClaims(file).filter(c => c.role === 'task')).toMatchObject([{ pid: 51 }]);
    expect(listClaims(file).find(c => c.role === 'task')?.stoppedAt).toBeUndefined();
  });

  it('never signals a pid the kernel handed to some other program', () => {
    seed([foreign({ pid: 31, subject: 'task:abc' })]);
    const killed: number[] = [];
    expect(
      stopWorkersFor('task:abc', undefined, {
        file,
        alive: () => true,
        commandOf: () => '/usr/sbin/cupsd -l',
        terminate: pid => (killed.push(pid), true),
      }),
    ).toEqual([]);
    expect(killed).toEqual([]);
  });

  it('KEEPS a worker that refused the signal, so the next event can ask again', () => {
    claimWorker({ pid: 41, role: 'task', command: 'claude', subject: 'task:abc' }, file);
    expect(
      stopWorkersFor('task:abc', undefined, {
        file,
        alive: () => true,
        commandOf: () => 'claude -p',
        terminate: () => false,
      }),
    ).toEqual([]);
    expect(listClaims(file)).toMatchObject([{ pid: 41 }]);
  });
});

describe('adopting workers a previous window left running', () => {
  const live = {
    alive: () => true,
    commandOf: () => '/opt/homebrew/bin/claude -p --model opus',
  };

  it('re-claims a live, matching worker with a run dir under this host, and the reap then spares it', () => {
    seed([foreign({ runDir: '/tmp/run-1', subject: 'abc123' })]);
    const adopted = adoptForeignWorkers({ file, ...live });
    expect(adopted).toMatchObject([
      { pid: 4242, subject: 'abc123', instance: INSTANCE_ID, host: process.pid },
    ]);
    expect(listClaims(file)).toMatchObject([{ pid: 4242, instance: INSTANCE_ID, host: process.pid }]);

    const killed: number[] = [];
    const reaped = reapForeignWorkers({ file, ...live, terminate: pid => (killed.push(pid), true) });
    expect(reaped.signalled).toEqual([]);
    expect(killed).toEqual([]);
    expect(listClaims(file)).toHaveLength(1);
  });

  it('does not adopt a claim with no run dir — an older build left nothing to follow', () => {
    seed([foreign()]);
    expect(adoptForeignWorkers({ file, ...live })).toEqual([]);
    expect(listClaims(file)).toMatchObject([{ instance: 'h-some-other-window' }]);
  });

  it('does not adopt a claim whose worker is gone', () => {
    seed([foreign({ runDir: '/tmp/run-1' })]);
    expect(adoptForeignWorkers({ file, ...live, alive: () => false })).toEqual([]);
    expect(listClaims(file)).toMatchObject([{ instance: 'h-some-other-window' }]);
  });

  it('does not adopt a recycled pid running something else', () => {
    seed([foreign({ runDir: '/tmp/run-1' })]);
    expect(adoptForeignWorkers({ file, ...live, commandOf: () => '/usr/bin/vim' })).toEqual([]);
  });

  it("does not adopt a live host's worker — that window is still watching it", () => {
    seed([foreign({ runDir: '/tmp/run-1', host: 999 })]);
    expect(adoptForeignWorkers({ file, ...live })).toEqual([]);
    expect(listClaims(file)).toMatchObject([{ host: 999 }]);
  });

  it('does not adopt a worker a previous window already stopped — the reap owns it until it exits', () => {
    seed([foreign({ runDir: '/tmp/run-1', host: 1111, stoppedAt: '2026-09-30T16:00:00.000Z' })]);
    expect(adoptForeignWorkers({ file, ...live, alive: pid => pid === 4242 })).toEqual([]);
    expect(listClaims(file)).toMatchObject([{ instance: 'h-some-other-window' }]);
  });
});
