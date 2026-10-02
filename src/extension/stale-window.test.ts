// oxlint-disable typescript/require-await -- the lane's ports return promises; the doubles have nothing to await
import { mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { staleSpawnEnvHold, type TaskSubject } from './stale-window.ts';
import { createValidateSupervisor, ValidateSpawn, ValidateState } from './validate-supervisor.ts';

async function settle(): Promise<void> {
  for (let i = 0; i < 8; i++) await new Promise(r => setTimeout(r, 0));
}

const HOST_START = Date.parse('2026-09-30T15:01:42Z');
const SPAWN_ENV_TASK: TaskSubject = {
  title: 'opencode workers may read /tmp',
  acs: ['opencodeSpawnEnv() allows external_directory'],
};
const OTHER_TASK: TaskSubject = { title: 'Board paints done tasks', acs: ['done tasks are paged'] };

describe('the validate lane holds a spawn-env subject on a stale window', () => {
  let dir = '';
  let bundle = '';
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'stale-window-'));
    bundle = join(dir, 'extension.cjs');
    writeFileSync(bundle, '');
  });
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  /** Bundle written at `builtAt`; one task queued; what the lane did with it. */
  async function run(task: TaskSubject, builtAt: number) {
    utimesSync(bundle, builtAt / 1000, builtAt / 1000);
    const spawned: string[] = [];
    const states: { state: ValidateState; detail: string }[] = [];
    const sup = createValidateSupervisor({
      spawn: async id => {
        spawned.push(id);
        return ValidateSpawn.worked;
      },
      staleWindow: async () => staleSpawnEnvHold(task, bundle, HOST_START),
      exclusiveRecheckMs: 60_000,
      onState: (state, detail) => states.push({ state, detail }),
    });
    sup.start();
    sup.enqueue('task:t');
    await settle();
    await sup.stop();
    return { spawned, states };
  }

  it('spawns nothing and names Reload Window when the bundle is newer than the host', async () => {
    const { spawned, states } = await run(SPAWN_ENV_TASK, HOST_START + 60_000);
    expect(spawned).toEqual([]);
    const held = states.find(s => s.state === ValidateState.held);
    expect(held?.detail).toContain('Developer: Reload Window');
  });

  it('dispatches when the bundle is not newer than the host', async () => {
    const { spawned } = await run(SPAWN_ENV_TASK, HOST_START - 60_000);
    expect(spawned).toEqual(['task:t']);
  });

  it('dispatches a subject that does not touch opencodeSpawnEnv(), however new the bundle', async () => {
    const { spawned } = await run(OTHER_TASK, HOST_START + 60_000);
    expect(spawned).toEqual(['task:t']);
  });
});
