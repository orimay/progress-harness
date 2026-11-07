// oxlint-disable typescript/require-await -- see below
// A test double that stands in for an async port is `async` because the PORT is — `spawn`,
// `judge`, `taskState`, `query` all return promises — not because it has anything to await. The
// rule reads the body and cannot see the contract; a forgotten await is still caught by
// `no-floating-promises`, which stays on.
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { runCliOperation } from './cli.ts';
import { pidAlive, readAgentWaits, readLiveAgents } from './liveness.ts';
import { useTestTimeout } from './test-timeout.ts';

// bun reads no config that carries a timeout — `vite.config.ts` is the test runner's and this suite is
// not run by the test runner — so the file sets its own. See shared/test-timeout.ts.
useTestTimeout();

function projectDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'guide-liveness-'));
  mkdirSync(join(dir, '.guide'), { recursive: true });
  return dir;
}

function sentinel(dir: string, name: string, lines: (number | string)[]): void {
  writeFileSync(join(dir, '.guide', name), `${lines.join('\n')}\n`);
}

const nowSec = () => Math.floor(Date.now() / 1000);

describe('pidAlive', () => {
  it('sees this very process as alive', () => {
    expect(pidAlive(process.pid)).toBe(true);
  });

  it('reports a pid that cannot exist as dead', () => {
    // macOS pids wrap well below this; nothing can be holding it.
    expect(pidAlive(4_000_000)).toBe(false);
  });

  it('treats a nonsense pid as dead rather than throwing', () => {
    expect(pidAlive(0)).toBe(false);
    expect(pidAlive(-1)).toBe(false);
    expect(pidAlive(Number.NaN)).toBe(false);
  });
});

// The user cannot read a stop notice while a worker is grinding away — they need to be able to
// ASK, from any terminal: "is a background agent running right now?"
describe('the liveness op answers on demand', () => {
  // Upstream shelled out to `bun cli.ts`; the vendored copy answers in-process through
  // `runCliOperation`, with the same request schema and JSON reply.
  const ask = async (dir: string) =>
    JSON.parse(runCliOperation(JSON.stringify({ op: 'liveness', projectDir: dir }))) as {
      running: boolean;
      live: { type: string }[];
    };

  it('says an agent is running, and which one', async () => {
    const dir = projectDir();
    sentinel(dir, 'agent-live-s1-guide-worker', [
      nowSec(),
      'progress-guide:guide-worker',
      'Execute task bd66',
      process.pid,
    ]);
    const answer = await ask(dir);
    expect(answer.running).toBe(true);
    expect(answer.live[0]?.type).toBe('progress-guide:guide-worker');
    rmSync(dir, { recursive: true, force: true });
  });

  it('says nothing is running when only a dead session left a file behind', async () => {
    const dir = projectDir();
    sentinel(dir, 'agent-live-s1-guide-worker', [
      nowSec(),
      'guide-worker',
      'Execute task bd66',
      4_000_000,
    ]);
    const answer = await ask(dir);
    expect(answer.running).toBe(false);
    expect(answer.live).toEqual([]);
    rmSync(dir, { recursive: true, force: true });
  });
});

describe('readLiveAgents', () => {
  it('reports nothing when the project has no .guide dir at all', () => {
    const dir = mkdtempSync(join(tmpdir(), 'guide-liveness-bare-'));
    expect(readLiveAgents(dir)).toEqual([]);
    rmSync(dir, { recursive: true, force: true });
  });

  it('reports a spawned agent whose owning process is still alive', () => {
    const dir = projectDir();
    const started = nowSec() - 42;
    sentinel(dir, 'agent-live-s1-progress-guide_guide-worker', [
      started,
      'progress-guide:guide-worker',
      'Execute task bd66',
      process.pid,
    ]);
    const live = readLiveAgents(dir);
    expect(live).toHaveLength(1);
    expect(live[0]).toMatchObject({
      type: 'progress-guide:guide-worker',
      description: 'Execute task bd66',
      startedAt: started,
      pid: process.pid,
    });
    rmSync(dir, { recursive: true, force: true });
  });

  it('does NOT report an agent whose process is gone — a stale sentinel is not a running agent', () => {
    const dir = projectDir();
    sentinel(dir, 'agent-live-s1-guide-worker', [
      nowSec(),
      'progress-guide:guide-worker',
      'Execute task bd66',
      4_000_000,
    ]);
    expect(readLiveAgents(dir)).toEqual([]);
    rmSync(dir, { recursive: true, force: true });
  });

  it('keeps a sentinel with no pid recorded — unverifiable is not the same as dead', () => {
    const dir = projectDir();
    sentinel(dir, 'agent-live-s1-guide-worker', [
      nowSec(),
      'progress-guide:guide-worker',
      'Execute task bd66',
    ]);
    const live = readLiveAgents(dir);
    expect(live).toHaveLength(1);
    expect(live[0]?.pid).toBeNull();
    rmSync(dir, { recursive: true, force: true });
  });

  it('ignores files that are not liveness sentinels', () => {
    const dir = projectDir();
    sentinel(dir, 'nonstop-askmode-s1', ['1']);
    sentinel(dir, 'transcript-offset-s1', ['1']);
    expect(readLiveAgents(dir)).toEqual([]);
    rmSync(dir, { recursive: true, force: true });
  });

  it('survives a garbled sentinel instead of throwing at the one moment status is needed', () => {
    const dir = projectDir();
    sentinel(dir, 'agent-live-s1-broken', ['not-a-number']);
    sentinel(dir, 'agent-live-s2-guide-worker', [
      nowSec(),
      'guide-worker',
      'Execute task x',
      process.pid,
    ]);
    const live = readLiveAgents(dir);
    expect(live.map(a => a.type)).toContain('guide-worker');
    rmSync(dir, { recursive: true, force: true });
  });

  it('lists every live lane, so one worker never hides another', () => {
    const dir = projectDir();
    sentinel(dir, 'agent-live-s1-guide-worker', [
      nowSec(),
      'guide-worker',
      'Execute task x',
      process.pid,
    ]);
    sentinel(dir, 'agent-live-s1-guide-triage-worker', [
      nowSec(),
      'guide-triage-worker',
      'Triage',
      process.pid,
    ]);
    expect(
      readLiveAgents(dir)
        .map(a => a.type)
        .sort(),
    ).toEqual(['guide-triage-worker', 'guide-worker']);
    rmSync(dir, { recursive: true, force: true });
  });
});

// The WAIT RECORD is a second, separate store, and separate on purpose: the `agent-live-` sentinels
// are deleted wholesale by lifecycle.sh on the Stop event that the gate itself reads, so a worker
// that outlives one parent turn — every backgrounded worker — has no sentinel left by the time the
// gate looks. `agent-wait-` files are written by the PARENT, removed when its Task call returns,
// and touched by nothing on Stop.
describe('readAgentWaits', () => {
  it('reads back what the parent recorded: agent, task and lease', () => {
    const dir = projectDir();
    sentinel(dir, 'agent-wait-tsk123', [nowSec() + 900, 'progress-guide:guide-worker', 'tsk123']);
    expect(readAgentWaits(dir)).toEqual([
      {
        agent: 'progress-guide:guide-worker',
        task: 'tsk123',
        expiresAt: expect.any(Number) as number,
      },
    ]);
    rmSync(dir, { recursive: true, force: true });
  });

  it('never mistakes a liveness sentinel for a wait record', () => {
    const dir = projectDir();
    sentinel(dir, 'agent-live-s1-guide-worker', [
      nowSec(),
      'guide-worker',
      'Execute task x',
      process.pid,
    ]);
    expect(readAgentWaits(dir)).toEqual([]);
    rmSync(dir, { recursive: true, force: true });
  });

  // An unreadable lease is reported as such (null), never as a fresh one: the gate treats it as
  // expired, which costs a loud block — the direction that cannot silence an abandoned task.
  it('reports a garbled or missing lease as null instead of throwing', () => {
    const dir = projectDir();
    sentinel(dir, 'agent-wait-broken', ['soon', 'progress-guide:guide-worker', 'broken']);
    expect(readAgentWaits(dir)).toEqual([
      { agent: 'progress-guide:guide-worker', task: 'broken', expiresAt: null },
    ]);
    rmSync(dir, { recursive: true, force: true });
  });

  it('returns nothing when the project has no .guide directory at all', () => {
    expect(readAgentWaits('/nonexistent-progress-guide-project')).toEqual([]);
  });
});
