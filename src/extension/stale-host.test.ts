import type { Surreal } from 'surrealdb';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createMemDb } from '../tracker/db/engine.ts';
import { insertMessage } from '../tracker/db/messages.ts';
import { insertTask } from '../tracker/db/tasks.ts';
import {
  missingWorkerFiles,
  planWorker,
  type WorkerBrief,
  workerCommand,
} from './agent-runtime.ts';
import { watchHostBundle } from './stale-host.ts';
import { createTaskSupervisor, TaskSpawn, TaskState } from './task-supervisor.ts';
import { createTriageSupervisor, TriageSpawn, TriageState } from './triage-supervisor.ts';
import { createValidateSupervisor, ValidateSpawn, ValidateState } from './validate-supervisor.ts';

/**
 * A WORKER IS NEVER BORN FROM A HOST THE DISK HAS MOVED ON FROM. msg:4altf6ckmhenj788ahsq: a
 * validator was spawned by a pre-reload host with an `--mcp-config` the rebuild had deleted. These
 * pin both halves: the host notices its bundle changed and every lane holds its next spawn, and a
 * spawn that gets past that anyway fails at startup naming the missing file.
 */

const NO_EMBED = { embedding: Array.from({ length: 384 }, () => 0) };

async function until(cond: () => boolean, ms = 5_000): Promise<void> {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    if (cond()) return;
    await new Promise(resolve => setTimeout(resolve, 20));
  }
}

let dir: string;
let bundle: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'stale-host-'));
  bundle = join(dir, 'extension.cjs');
  writeFileSync(bundle, 'module.exports = 1;\n');
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe('the host fingerprints its own bundle', () => {
  it('is fresh until the bundle changes, and says to reload once it has', () => {
    const stale = watchHostBundle(bundle);
    expect(stale()).toBeNull();
    // A rebuild that produced the same bytes is no change: nothing in memory is out of date.
    writeFileSync(bundle, 'module.exports = 1;\n');
    expect(stale()).toBeNull();
    writeFileSync(bundle, 'module.exports = 2;\n');
    expect(stale()).toContain('Reload Window');
  });

  it('reads a bundle removed from disk as stale', () => {
    const stale = watchHostBundle(bundle);
    rmSync(bundle);
    expect(stale()).toContain('removed from disk');
  });
});

describe('every lane holds its next spawn while the host is stale', () => {
  let db: Surreal;
  beforeEach(async () => {
    ({ db } = await createMemDb(`harness-stale-host_${Date.now()}`));
  });
  afterEach(async () => {
    await db.close();
  });

  it('task lane', async () => {
    await insertTask(db, { title: 'a task behind a rebuild', summary: 'waiting' }, NO_EMBED);
    writeFileSync(bundle, 'rebuilt');
    const stale = watchHostBundle(bundle);
    writeFileSync(bundle, 'rebuilt again');
    const details: string[] = [];
    let spawned = 0;
    const sup = createTaskSupervisor({
      connect: () => Promise.resolve(db),
      staleHost: stale,
      onState: (state, detail) => {
        if (state === TaskState.held) details.push(detail);
      },
      spawn: () => {
        spawned++;
        return Promise.resolve(TaskSpawn.worked);
      },
    });
    sup.start();
    await until(() => details.length > 0);
    expect(sup.state()).toBe(TaskState.held);
    expect(details[0]).toContain('Reload Window');
    expect(spawned).toBe(0);
    await sup.stop();
  });

  it('validate lane', async () => {
    const stale = watchHostBundle(bundle);
    writeFileSync(bundle, 'rebuilt');
    let spawned = 0;
    const sup = createValidateSupervisor({
      staleHost: stale,
      spawn: () => {
        spawned++;
        return Promise.resolve(ValidateSpawn.worked);
      },
    });
    sup.start();
    sup.enqueue('task:abc');
    await until(() => sup.state() === ValidateState.held);
    expect(sup.state()).toBe(ValidateState.held);
    expect(spawned).toBe(0);
    await sup.stop();
  });

  it('triage lane', async () => {
    await insertMessage(db, 'a message behind a rebuild');
    const stale = watchHostBundle(bundle);
    writeFileSync(bundle, 'rebuilt');
    let spawned = 0;
    const sup = createTriageSupervisor({
      connect: () => Promise.resolve(db),
      staleHost: stale,
      spawn: () => {
        spawned++;
        return Promise.resolve(TriageSpawn.worked);
      },
    });
    sup.start();
    await until(() => sup.state() === TriageState.held);
    expect(sup.state()).toBe(TriageState.held);
    expect(spawned).toBe(0);
    await sup.stop();
  });
});

describe('a spawn that gets past the hold fails at startup', () => {
  const briefOf = (over: Partial<WorkerBrief>): WorkerBrief => ({
    role: 'validate',
    model: 'claude-sonnet-5',
    profile: { name: 'default', backend: 'claude', models: [] },
    brief: 'b',
    guideCliBin: process.execPath,
    nodeBin: process.execPath,
    projectRoot: process.cwd(),
    idleMs: 30_000,
    ...over,
  });

  it('names the file the worker was handed that is not on disk', () => {
    const gone = join(dir, 'guide-mcp.cjs');
    const brief = briefOf({ sessionArgs: ['--mcp-config', gone] });
    expect(missingWorkerFiles(brief, workerCommand(brief))).toEqual([gone]);
    expect(() => planWorker(brief)).toThrow(`worker cannot start: ${gone} is missing`);
  });

  it('passes a worker whose files all exist', () => {
    const brief = briefOf({});
    expect(missingWorkerFiles(brief, workerCommand(brief))).toEqual([]);
  });
});
