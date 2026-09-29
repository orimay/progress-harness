/**
 * EVERY WORKER ON A TASK RUNS IN A CONVERSATION THE HARNESS NAMED, AND THE NAME IS RECORDED.
 *
 * Neither CLI tells the harness where a `-p` run's transcript is. So each worker on a task is
 * spawned under a session the harness chose (its backend's `newSession`), and the record is kept
 * here: the supervisor's judge reads exactly that transcript instead of guessing among the files
 * beside it, and the context meter tails it.
 *
 * A task left mid-run is always taken over by a FRESH session briefed with the whole work log.
 * USER, 2026-09-26: "restarting session with list of logged progress feels like a much better
 * approach" — a successor briefed from the log starts at the ~20K floor, while a resumed
 * conversation re-reads every turn the last worker took, on every turn it takes.
 *
 * One record per role and task, overwritten by each spawn. It lives in `<root>/.guide/`, beside the
 * tracker it is about, and is never what creates that folder (see `folder-ownership.ts`).
 */
import { existsSync, readFileSync, renameSync, writeFileSync } from 'fs';
import { dirname, join } from 'path';
import type { Profile } from '../shared/protocol.ts';
import { backendFor, type SessionRecord } from './backends/index.ts';

/** What `planSession` hands the spawn. */
export interface SessionPlan {
  args: string[];
  /** The transcript the CLI writes this run to, when it keeps one the context meter can read. */
  transcript?: string;
}

export function sessionsPath(root: string): string {
  return join(root, '.guide', 'worker-sessions.json');
}

type Store = Record<string, SessionRecord>;

function read(file: string): Store {
  try {
    const parsed: unknown = JSON.parse(readFileSync(file, 'utf8'));
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? (parsed as Store) : {};
  } catch {
    return {};
  }
}

/** Record `session` under `key`, re-reading first: another lane may have written its own since. */
function record(file: string, key: string, session: SessionRecord): void {
  // No `.guide/` = no tracker here, and this record is never the thing that makes one.
  if (!existsSync(dirname(file))) return;
  const store = read(file);
  store[key] = session;
  try {
    const tmp = `${file}.${process.pid}.tmp`;
    writeFileSync(tmp, JSON.stringify(store, null, 2));
    renameSync(tmp, file);
  } catch {
    /* best-effort: losing it costs the judge an exact pointer, never the run */
  }
}

/** The conversation the latest `role` worker on `task` was spawned into. */
export function recordedSession(root: string, role: string, task: string): SessionRecord | undefined {
  const rec = read(sessionsPath(root))[`${role}:${task}`];
  return rec && typeof rec.backend === 'string' ? rec : undefined;
}

/** Name a new conversation for the worker on `role`:`task`, and record it. */
export function planSession(opts: {
  root: string;
  role: string;
  task: string;
  profile: Profile;
  /** Test seam: the home directory the CLIs store under. */
  home?: string;
}): SessionPlan | undefined {
  const key = `${opts.role}:${opts.task}`;
  const started = backendFor(opts.profile).newSession?.({
    root: opts.root,
    key,
    profile: opts.profile,
    home: opts.home,
  });
  if (!started) return undefined;
  record(sessionsPath(opts.root), key, started.record);
  return { args: started.args, transcript: started.transcript };
}
