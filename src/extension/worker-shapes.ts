/**
 * REAL WORKER SESSIONS, as the step log records them — the fixture every lane test builds on.
 *
 * Lane tests used to stub `spawn` with whatever the case needed: a function that flipped a row,
 * appended a log line, resolved late. None of them could express the session that actually broke
 * the lanes — a worker that resumed, wrote "resumed here — next: run the probe" and returned
 * inside a minute — so 175 green tests sat on top of a task respawned 30 times in 45 minutes.
 *
 * These are transcripts in the shim's own format (`agent-runtime.ts` writes it, `parseStepBlocks`
 * reads it), so a test that uses one exercises the REAL classification, not a second opinion about
 * what a worker looks like. Add a shape here when a new session shape is observed in the wild.
 */

import { footprintOf, parseStepBlocks } from './agent-runtime.ts';
import { spawnFor, type TaskSpawn } from './task-supervisor.ts';

/** One `guide step` call, written exactly as the shim tees it: base64 request, output, `--end--`. */
function call(req: Record<string, string>, out: string): string {
  const encoded = Buffer.from(JSON.stringify(req), 'utf8').toString('base64');
  return `# req ${encoded}\n${out}\n--end--\n`;
}

const TASK = 'tmmhvmhc5ply524j9wp2';

/** Named sessions. Each is a whole step log, in the order the calls were made. */
export const WorkerShapes = {
  /**
   * THE LOOP, measured 2026-09-17: resume, log the next step, return. Thirty of these ran
   * back-to-back on one task and the task never moved.
   */
  resumedAndPlanned:
    call({ page: 'start', task: TASK }, 'work page for the resumed task') +
    call(
      { page: 'progress', task: TASK },
      'logged: resumed here — next: run scripts/create-task-intent-probe.mjs',
    ),

  /** A session that finished the task: read the work, logged what it did, completed. */
  finished:
    call({ page: 'start', task: TASK }, 'work page') +
    call({ page: 'work', task: TASK }, 'the acceptance checks') +
    call({ page: 'progress', task: TASK }, 'logged: probe built and run') +
    call({ page: 'complete', task: TASK }, 'completed — handed to validation'),

  /** A session that ended by parking a decision nobody but the user can make. */
  parkedQuestion:
    call({ page: 'start', task: TASK }, 'work page') +
    call({ page: 'question', task: TASK }, 'parked: which root should the probe use?'),

  /** A session that did real work and stopped mid-task — split the task and ran out of room. */
  changedSomething:
    call({ page: 'start', task: TASK }, 'work page') +
    call({ page: 'split', task: TASK }, 'split into two leaves'),

  /** A session that only looked at things and returned. */
  readOnly:
    call({ page: 'start', task: TASK }, 'work page') +
    call({ page: 'work', task: TASK }, 'the acceptance checks'),

  /** A worker that never reached the tracker at all — died, or refused to start. */
  silent: '',
} as const;

export type WorkerShape = keyof typeof WorkerShapes;

/**
 * The outcome the HOST would report to a lane for this session — the shim's own parser and the
 * host's one rule (`spawnFor`), so a lane test cannot quietly hold a different opinion of what a
 * worker did than the extension does.
 */
export function spawnOfShape(log: string): TaskSpawn {
  return spawnFor(footprintOf(parseStepBlocks(log)));
}
