import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { MessageRecord } from '../tracker/db/schema.ts';
import { ArgvKind } from '../tracker/argv.ts';
import { listUnprocessedMessages } from '../tracker/db/messages.ts';
import { listAllTasks } from '../tracker/db/tasks.ts';
import { shortId } from '../tracker/display.ts';
import { runStep } from '../tracker/step.ts';
import { fileCapture } from './folder-capture.ts';
import { connectGuide, disposeGuide, setGuideRuntime } from './guide.ts';
import { createTriageSupervisor, TriageSpawn } from './triage-supervisor.ts';

/**
 * TRIAGE BELONGS TO THE MESSAGE'S FOLDER (msg:45hh7iiu1sm573p7czod). Each folder tab is its own
 * tracker with its own triage lane. Words typed in folder A, sent while the user has already moved
 * to folder B, are triaged by A's lane alone, and the tasks that triage files are A's; B's lane
 * never sees the message and B's board never shows it or its tasks.
 */
const A = mkdtempSync(join(tmpdir(), 'harness-triage-a-'));
const B = mkdtempSync(join(tmpdir(), 'harness-triage-b-'));
const WORDS = 'the folder A ask: show a clock in the footer';
const prevEngine = process.env.GUIDE_ENGINE;

/** One tracker page in folder `root`, as a worker pinned there runs it; its exit code. */
async function step(root: string, payload: unknown): Promise<number> {
  const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
  try {
    return await runStep(await connectGuide(root), JSON.stringify(payload), ArgvKind.requests);
  } finally {
    log.mockRestore();
  }
}

/** What a triage worker in `root` does with `message`: one criterion, one task, done. */
async function triage(root: string, message: MessageRecord): Promise<void> {
  const sid = shortId(message.id);
  const base = { page: 'triage', role: 'triage', message: sid };
  await step(root, { ...base, acs: ['The footer shows a clock'] });
  await step(root, {
    ...base,
    triage: 'extract',
    ac: 1,
    ask: 'Show a clock in the footer',
    verify: 'The footer renders the current time',
    summary: 'Footer clock',
    confirm: true,
  });
  await step(root, { ...base, triage: 'done', resolved: [1], confirm: true });
}

/** A folder's triage lane, the way the host wires it: its own connection, its own spawns. */
function lane(root: string) {
  const served: MessageRecord[] = [];
  let idle: () => void = () => undefined;
  const settled = new Promise<void>(resolve => {
    idle = resolve;
  });
  const supervisor = createTriageSupervisor({
    connect: () => connectGuide(root),
    spawn: async message => {
      served.push(message);
      await triage(root, message);
      return TriageSpawn.worked;
    },
    onState: (state, detail) => {
      if (state === 'idle' && detail.startsWith('no unprocessed messages')) idle();
    },
  });
  return { served, settled, supervisor };
}

/** Every word folder `root`'s board could show from its tracker. */
async function board(root: string): Promise<string> {
  const db = await connectGuide(root);
  return JSON.stringify([await listAllTasks(db), await listUnprocessedMessages(db)]);
}

beforeAll(() => {
  // One in-memory store per folder runtime, no daemon.
  process.env.GUIDE_ENGINE = 'mem';
  for (const root of [A, B]) mkdirSync(join(root, '.guide'), { recursive: true });
  setGuideRuntime(A);
  setGuideRuntime(B);
});
afterAll(() => {
  disposeGuide();
  if (prevEngine === undefined) delete process.env.GUIDE_ENGINE;
  else process.env.GUIDE_ENGINE = prevEngine;
  for (const root of [A, B]) rmSync(root, { recursive: true, force: true });
});

describe('triage across two folders', () => {
  it("a message typed in A while B is active is triaged in A only, and its tasks are A's", async () => {
    // The user typed in A, then switched to B before the capture landed.
    setGuideRuntime(B);
    await fileCapture(A, WORDS, []);

    const a = lane(A);
    const b = lane(B);
    a.supervisor.start();
    b.supervisor.start();
    await Promise.all([a.settled, b.settled]);
    await a.supervisor.stop();
    await b.supervisor.stop();

    expect(a.served.map(m => m.text)).toEqual([WORDS]);
    expect(b.served).toEqual([]);

    const tasksA = await listAllTasks(await connectGuide(A));
    expect(tasksA.map(t => t.summary)).toEqual(['Footer clock']);
    expect(await listUnprocessedMessages(await connectGuide(A))).toEqual([]);

    expect(await listAllTasks(await connectGuide(B))).toEqual([]);
    const shownInB = await board(B);
    expect(shownInB).not.toContain('Footer clock');
    expect(shownInB).not.toContain(WORDS);
  });

  it("the host binds each folder's lane and its worker to that folder's root", () => {
    // Host wiring the harness cannot call outside a window: read it, as adopted-workers.test.ts does.
    const host = readFileSync(join(__dirname, 'index.ts'), 'utf8');
    const body = (fn: string) => host.slice(host.indexOf(fn), host.indexOf('\n}\n', host.indexOf(fn)));
    const lane = body('function startTriageSupervisor(');
    expect(lane).toContain('connect: () => connectToRoot(s)');
    expect(lane).toContain('buildHarnessContext(context, s)');
    expect(body('function buildHarnessContext(')).toContain('const projectRoot = s.root;');
  });
});
