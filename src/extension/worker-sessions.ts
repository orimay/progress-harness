/**
 * A CLAUDE WORKER THAT WAS CUT OFF IS CONTINUED IN ITS OWN CONVERSATION.
 *
 * USER, 2026-09-25: "when a worker is interrupted (e.g. due to a window reload or tokens running
 * out), we need to be able to continue the session … The idea is to save on tokens, research and
 * context". Until this file, a resume spawn was a fresh `claude -p` handed the task's work log: the
 * code it had read, the checks it had run and every reason it had not yet written down were gone,
 * and the next worker paid for all of them again.
 *
 * So every Claude worker on a task is spawned with a session id the harness chose
 * (`--session-id <uuid>`), and that id is recorded here next to the transcript the CLI writes for
 * it. A RESUME spawn — the task is still `in_progress` — whose transcript is still on disk is
 * started with `--resume <id>` instead, and gets the same conversation back.
 *
 * ACROSS ACCOUNTS. "Tokens running out" means the next worker usually runs as ANOTHER Claude
 * account, and each account keeps its sessions under its own config dir. MEASURED 2026-09-25 with
 * claude 2.1.282: a transcript copied into the other account's `projects/<slug>/` resumes there
 * with the conversation intact. So the file is copied across when the account changed.
 *
 * OPENCODE. `opencode run` cannot be handed an id to create a session under — it only continues
 * one (`--session <id>`) — but it takes a `--title`. So an opencode worker is spawned with a title
 * unique to it, and a resume looks that title up in `opencode session list --format json` and
 * continues the id found there. MEASURED 2026-09-25 with opencode 1.18.30: the continued run
 * answered from the earlier turn, and it stayed one session under the one title. opencode keeps
 * its sessions in one store whatever the model, so nothing is copied.
 *
 * ACROSS FAMILIES. A resume spawn of the OTHER family gets the conversation converted into its
 * own store (`session-transfer.ts`) and continues that. Each record then names its `peer` in the
 * other family and how long it was when the two were in sync (`synced`), so switching back does not
 * start a third conversation: only what was said since is appended to the peer, which is resumed —
 * Claude → opencode → Claude continues the first Claude session, extended by the opencode work.
 *
 * One record per role and task, overwritten by each spawn: only the LATEST worker's conversation
 * is continued.
 *
 * EXCEPT AFTER A HANDOFF. A worker whose context grew too large ends its session itself with the
 * tracker's `handoff` page, having logged its last steps. Continuing that conversation would hand
 * the successor the very context it was ended to shed, so the record is marked (`markHandoff`) and
 * the next spawn starts a new session, briefed from the task and its whole work log.
 *
 * AND ONLY WHEN IT WAS SHORT. USER, 2026-09-26: "disable the session takeover for agents, as
 * sessions grow long." A continued conversation re-reads its whole history on every turn, so it
 * is continued only when the harness measured its last turn under `CONTEXT_SOFT_CAP` (`context`,
 * recorded by `markContext`). Anything else — unmeasured (opencode, an adopted run), long, or
 * handed off — starts fresh from the task and its work log (`context-cap.ts`).
 *
 * The record lives in `<root>/.guide/`, beside the tracker it is about, and is never what creates
 * that folder (see `folder-ownership.ts`). It survives a reboot, as the transcripts do.
 */
import { execFile } from 'child_process';
import { randomUUID } from 'crypto';
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'fs';
import { homedir, tmpdir } from 'os';
import { dirname, join } from 'path';
import { promisify } from 'util';
import { opencodeWorkerBin } from './agent-runtime.ts';
import { CONTEXT_SOFT_CAP } from './context-cap.ts';
import {
  claudeLines,
  claudeTurns,
  type OpencodeExport,
  opencodeMessages,
  opencodeSession,
  opencodeTurns,
} from './session-transfer.ts';

/** One recorded Claude worker conversation. */
export interface WorkerSession {
  sessionId: string;
  /** Where the CLI writes it — the account's config dir, then the project slug. */
  transcript: string;
  /** The opencode session (its title) this conversation was carried to or from … */
  peer?: string;
  /** … and how many transcript lines the two had in common then. */
  synced?: number;
  /** The worker ended this conversation with `handoff`: the next spawn must not continue it. */
  handoff?: true;
  /** Its last turn's context size, as the harness measured it — see `continuable`. */
  context?: number;
}

/** One recorded opencode worker conversation: the title it was spawned under. */
export interface OpencodeSession {
  title: string;
  /** The Claude session this conversation was carried to or from … */
  peer?: Pick<WorkerSession, 'sessionId' | 'transcript'>;
  /** … and how many messages the two had in common then. */
  synced?: number;
  /** See `WorkerSession.handoff`. */
  handoff?: true;
  /** See `WorkerSession.context`. */
  context?: number;
}

/** What `planSession` hands the spawn: the CLI flags, and whether it is a continuation. */
export interface SessionPlan {
  args: string[];
  /** True when `args` resume an earlier conversation, so the brief is a continuation, not a start. */
  resumed: boolean;
  /** True when the previous worker handed off: a fresh session that must be briefed with the whole log. */
  handedOff: boolean;
  sessionId: string;
  /** The transcript the CLI writes this run to — the one the context meter reads. */
  transcript: string;
}

export function sessionsPath(root: string): string {
  return join(root, '.guide', 'worker-sessions.json');
}

/** `cwd` as the CLIs record it: symlinks resolved (`/tmp` is `/private/tmp` on macOS). */
function realCwd(cwd: string): string {
  try {
    return realpathSync(cwd);
  } catch {
    /* a cwd that does not exist yet is spelled as given */
    return cwd;
  }
}

/**
 * The file the claude CLI keeps a session in: one JSONL per session, under a directory named
 * after the REAL working directory with every non-alphanumeric character replaced by a dash
 * (`/tmp/x` is recorded as `-private-tmp-x` on macOS). `configDir` empty = the CLI's own default.
 */
export function claudeTranscriptPath(
  configDir: string,
  cwd: string,
  sessionId: string,
  home = homedir(),
): string {
  const slug = realCwd(cwd).replace(/[^a-zA-Z0-9]/g, '-');
  return join(configDir || join(home, '.claude'), 'projects', slug, `${sessionId}.jsonl`);
}

type Store = Record<string, OpencodeSession | WorkerSession>;

function read(file: string): Store {
  try {
    const parsed: unknown = JSON.parse(readFileSync(file, 'utf8'));
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? (parsed as Store) : {};
  } catch {
    return {};
  }
}

function write(file: string, store: Store): void {
  // No `.guide/` = no tracker here, and this record is never the thing that makes one.
  if (!existsSync(dirname(file))) return;
  try {
    const tmp = `${file}.${process.pid}.tmp`;
    writeFileSync(tmp, JSON.stringify(store, null, 2));
    renameSync(tmp, file);
  } catch {
    /* best-effort: losing it costs one resume its context, never the run */
  }
}

/** Record `session` under `key`, re-reading first: another lane may have written its own since. */
function record(file: string, key: string, session: OpencodeSession | WorkerSession): void {
  const store = read(file);
  store[key] = session;
  write(file, store);
}

/** The worker on `role`:`task` ended its session with `handoff`, so the next one starts fresh. */
export function markHandoff(root: string, role: string, task: string): void {
  const file = sessionsPath(root);
  const key = `${role}:${task}`;
  const prior = read(file)[key];
  if (prior) record(file, key, { ...prior, handoff: true });
}

/** The context size the harness measured on the last turn of `role`:`task`'s latest run. */
export function markContext(root: string, role: string, task: string, tokens: number): void {
  const file = sessionsPath(root);
  const key = `${role}:${task}`;
  const prior = read(file)[key];
  if (prior) record(file, key, { ...prior, context: tokens });
}

/**
 * A recorded conversation the next worker may continue: continuation is switched on, the session
 * was not handed off, and it was measured short.
 *
 * OFF BY DEFAULT. USER, 2026-09-26: "restarting session with list of logged progress feels like a
 * much better approach" — a successor briefed from the work log starts at the ~20K floor, while a
 * resumed conversation re-reads every turn the last worker took, on every turn it takes. So a task
 * left mid-run is always taken over by a FRESH session briefed with the whole log (`handedOff`).
 * The resume and cross-family transfer paths below are kept, and tested, behind `continueSessions`.
 */
function continuable(prior: OpencodeSession | WorkerSession, continueSessions = false): boolean {
  return (
    continueSessions &&
    prior.handoff !== true &&
    prior.context !== undefined &&
    prior.context < CONTEXT_SOFT_CAP
  );
}

/** The conversation the latest `role` worker on `task` was spawned into — the exact place the
 *  supervisor's judge reads it from, instead of guessing among the files beside it. */
export function recordedSession(
  root: string,
  role: string,
  task: string,
): OpencodeSession | undefined | WorkerSession {
  return read(sessionsPath(root))[`${role}:${task}`];
}

function transcriptLines(file: string): string[] {
  return readFileSync(file, 'utf8').split('\n').filter(Boolean);
}

/** The opencode CLI's session store, run in `cwd`. A seam, so tests can play opencode. */
export interface OpencodeCli {
  list(
    cwd: string,
  ): Promise<{ id: string; title: string; directory?: string; projectId?: string }[]>;
  export(cwd: string, id: string): Promise<OpencodeExport>;
  import(cwd: string, session: OpencodeExport): Promise<void>;
}

const run = (cwd: string, args: string[]) =>
  promisify(execFile)(opencodeWorkerBin(), args, {
    cwd,
    timeout: 60_000,
    maxBuffer: 256 * 1024 * 1024,
  });

const opencodeCli: OpencodeCli = {
  async list(cwd) {
    const parsed: unknown = JSON.parse(
      // Without `-n` only the 100 most recent are listed, and an older worker's session is missed.
      (await run(cwd, ['session', 'list', '--max-count', '1000000', '--format', 'json'])).stdout,
    );
    return Array.isArray(parsed) ? (parsed as { id: string; title: string }[]) : [];
  },
  async export(cwd, id) {
    return JSON.parse((await run(cwd, ['export', id])).stdout) as OpencodeExport;
  },
  async import(cwd, session) {
    const dir = mkdtempSync(join(tmpdir(), 'guide-session-'));
    try {
      const file = join(dir, 'session.json');
      writeFileSync(file, JSON.stringify(session));
      await run(cwd, ['import', file]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  },
};

/**
 * Decide how a Claude worker on `task` starts, and record the session it will write.
 *
 * `resume` is the lane's own verdict that the task was left mid-run. Only then is an earlier
 * conversation continued: a task that went back to the pool, or was rejected and started again, is
 * a fresh start by the tracker's account, and its brief says so.
 */
export async function planSession(opts: {
  root: string;
  role: string;
  task: string;
  /** The new worker's account config dir; empty = the CLI default. */
  configDir: string;
  resume: boolean;
  /** Continue the recorded conversation instead of starting fresh — see `continuable`. */
  continueSessions?: boolean;
  /** Test seams. */
  home?: string;
  opencode?: OpencodeCli;
}): Promise<SessionPlan> {
  const file = sessionsPath(opts.root);
  const key = `${opts.role}:${opts.task}`;
  const prior = read(file)[key];
  const handedOff = opts.resume && !(prior && continuable(prior, opts.continueSessions));
  const resume = opts.resume && !handedOff;
  const here = (id: string) => claudeTranscriptPath(opts.configDir, opts.root, id, opts.home);
  const resumed = (session: WorkerSession): SessionPlan => {
    record(file, key, session);
    return {
      args: ['--resume', session.sessionId],
      resumed: true,
      handedOff: false,
      sessionId: session.sessionId,
      transcript: session.transcript,
    };
  };
  if (resume && prior && 'transcript' in prior && existsSync(prior.transcript)) {
    try {
      const transcript = here(prior.sessionId);
      if (transcript !== prior.transcript) {
        mkdirSync(dirname(transcript), { recursive: true });
        copyFileSync(prior.transcript, transcript);
      }
      return resumed({ ...prior, transcript });
    } catch {
      /* the copy failed: start fresh below rather than resume something that is not there */
    }
  }
  if (resume && prior && 'title' in prior) {
    try {
      const carried = await fromOpencode(prior, opts.root, here, opts.opencode ?? opencodeCli);
      if (carried) return resumed(carried);
    } catch {
      /* opencode could not hand its session over: start fresh below */
    }
  }
  const sessionId = randomUUID();
  const transcript = here(sessionId);
  record(file, key, { sessionId, transcript });
  return { args: ['--session-id', sessionId], resumed: false, handedOff, sessionId, transcript };
}

/**
 * The opencode conversation `prior` names, written as a Claude transcript. Into the Claude session
 * it was itself carried from, when that is still on disk — only the messages past `synced` are
 * appended — otherwise into a new one. Undefined when opencode no longer has it, or it is empty.
 */
async function fromOpencode(
  prior: OpencodeSession,
  root: string,
  here: (id: string) => string,
  cli: OpencodeCli,
): Promise<undefined | WorkerSession> {
  const found = (await cli.list(root)).find(s => s.title === prior.title);
  if (!found) return undefined;
  const { messages } = await cli.export(root, found.id);
  const peer = prior.peer && existsSync(prior.peer.transcript) ? prior.peer : undefined;
  const turns = opencodeTurns(messages.slice(peer ? (prior.synced ?? 0) : 0));
  if (!peer && turns.length === 0) return undefined;
  const sessionId = peer?.sessionId ?? randomUUID();
  const existing = peer ? transcriptLines(peer.transcript) : [];
  const lines = [...existing, ...claudeLines(turns, { sessionId, cwd: realCwd(root), existing })];
  const transcript = here(sessionId);
  mkdirSync(dirname(transcript), { recursive: true });
  writeFileSync(transcript, `${lines.join('\n')}\n`);
  return { sessionId, transcript, peer: prior.title, synced: lines.length };
}

/**
 * `planSession` for an opencode worker: continue the recorded session when `resume` and opencode
 * still lists it — or carry a recorded Claude conversation over — otherwise start one under a fresh
 * title and record that.
 */
export async function planOpencodeSession(opts: {
  root: string;
  role: string;
  task: string;
  resume: boolean;
  /** See `planSession`. */
  continueSessions?: boolean;
  /** The worker's `provider/model`, stamped on carried-over messages. */
  model?: string;
  /** Test seam. */
  opencode?: OpencodeCli;
}): Promise<Pick<SessionPlan, 'args' | 'handedOff' | 'resumed'> & { transcript?: undefined }> {
  const file = sessionsPath(opts.root);
  const key = `${opts.role}:${opts.task}`;
  const cli = opts.opencode ?? opencodeCli;
  const prior = read(file)[key];
  const handedOff = opts.resume && !(prior && continuable(prior, opts.continueSessions));
  const resume = opts.resume && !handedOff;
  if (resume && prior && 'title' in prior) {
    try {
      const found = (await cli.list(opts.root)).find(s => s.title === prior.title);
      if (found) return { args: ['--session', found.id], resumed: true, handedOff: false };
    } catch {
      /* opencode could not list its sessions: start fresh below */
    }
  }
  if (resume && prior && 'transcript' in prior && existsSync(prior.transcript)) {
    try {
      const carried = await fromClaude(prior, key, opts.root, opts.model ?? '', cli);
      if (carried) {
        record(file, key, carried.session);
        return { args: ['--session', carried.id], resumed: true, handedOff: false };
      }
    } catch {
      /* opencode would not take the conversation: start fresh below */
    }
  }
  const title = `guide ${key} ${randomUUID()}`;
  record(file, key, { title });
  return { args: ['--title', title], resumed: false, handedOff };
}

/**
 * The Claude conversation `prior` names, imported into opencode. Into the opencode session it was
 * itself carried from, when opencode still has it — only the lines past `synced` are appended —
 * otherwise into a new one. Undefined when the transcript holds no conversation.
 */
async function fromClaude(
  prior: WorkerSession,
  key: string,
  root: string,
  model: string,
  cli: OpencodeCli,
): Promise<undefined | { id: string; session: OpencodeSession }> {
  const listed = await cli.list(root);
  const cwd = realCwd(root);
  const peer = prior.peer ? listed.find(s => s.title === prior.peer) : undefined;
  const turns = claudeTurns(
    transcriptLines(prior.transcript).slice(peer ? (prior.synced ?? 0) : 0),
  );
  let session: OpencodeExport;
  let title: string;
  if (peer && prior.peer) {
    title = prior.peer;
    session = await cli.export(root, peer.id);
    session.messages.push(...opencodeMessages(turns, { sessionId: peer.id, cwd, model }));
  } else {
    if (turns.length === 0) return undefined;
    title = `guide ${key} ${randomUUID()}`;
    // opencode files a session under the project of its directory; an existing one names it.
    const projectID = listed.find(s => s.directory === cwd)?.projectId ?? 'global';
    session = opencodeSession(turns, { title, cwd, model, projectID });
  }
  if (turns.length > 0) await cli.import(root, session);
  const { sessionId, transcript } = prior;
  return {
    id: session.info.id,
    session: { title, peer: { sessionId, transcript }, synced: session.messages.length },
  };
}
