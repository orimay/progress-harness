/**
 * The in-process face of the vendored tracker — the extension host's substitute for the
 * subprocess bridge the harness used to shell out to. Everything `index.ts`'s `main()` did to
 * `process.argv` / `process.stdin` / `process.exit` is injected here instead (see cli-env.ts),
 * and console output is captured so a command answer is exactly as parseable as the CLI's was.
 */

import { format } from 'node:util';
import type { Surreal } from 'surrealdb';
import { CLI, ExitSignal, stdinFrom } from './cli-env.ts';
import { cliMain } from './index.ts';
import { connectDb } from './db/daemon.ts';
import { createMemDb } from './db/engine.ts';
import { counts } from './db/tasks.ts';
import { countTriagingMessages, countUnprocessedMessages } from './db/messages.ts';
import { readLiveLane } from './live-lane.ts';
import type { GuideCounts } from '../engine/core.ts';

export interface TrackerCommandResult {
  code: number;
  stdout: string;
  stderr: string;
}

export interface BoardCounts extends GuideCounts {
  /** The observed lane while workers run (read off the liveness sentinels). */
  liveLane: string | null;
  taskCount: number;
}

function formatArgs(args: unknown[]): string {
  return args.map(a => (typeof a === 'string' ? a : format(a))).join(' ');
}

/**
 * One tracker connection and command surface for a project root. Create per harness loop: `call`
 * runs the vendored CLI dispatch exactly as it ran as a subprocess; `connect`/`board` reuse the
 * SAME underlying daemon connection for the live board, so the extension never pays a second
 * connection or a second daemon.
 */
export class TrackerRuntime {
  readonly root: string;
  private db: Surreal | null = null;
  /** Serializes `call`s: the CLI singleton (argv/stdin/env/console) is process-global, so two
   *  interleaved invocations would corrupt each other's state. Callers (a worker's in-flight step
   *  and the host's count reads) queue instead of failing. */
  private tail: Promise<unknown> = Promise.resolve();

  constructor(root: string) {
    this.root = root;
  }

  /**
   * Run one tracker command (`counts`, `step '<json>'`, `status`, `watch`, …). Returns the exit
   * code and the captured stdout/stderr — the modern, promises-based shape of the subprocess call.
   */
  async call(argv: string[], stdin = ''): Promise<TrackerCommandResult> {
    const run = this.runOne(argv, stdin);
    const result = this.tail.then(() => run, () => run);
    // Swallow the tail's rejection so one failed command does not break the queue itself.
    this.tail = result.then(
      () => undefined,
      () => undefined,
    );
    return result;
  }

  private async runOne(argv: string[], stdin: string): Promise<TrackerCommandResult> {
    const out: string[] = [];
    const err: string[] = [];
    const origLog = console.log;
    const origError = console.error;
    const origWarn = console.warn;
    console.log = (...as) => out.push(formatArgs(as));
    console.error = (...as) => err.push(formatArgs(as));
    console.warn = (...as) => err.push(formatArgs(as));

    const prevArgv = CLI.argv;
    const prevStdin = CLI.stdin;
    const prevIsTTY = CLI.isTTY;
    const prevRoot = process.env.GUIDE_PROJECT_ROOT;
    const prevDbDir = process.env.GUIDE_DB_DIR;
    const errors: string[] = [];
    try {
      CLI.argv = ['<host>', '<tracker>', ...argv];
      // `step -` reads its payload here; deeper commands that read env use the project root.
      CLI.stdin = stdinFrom(stdin);
      CLI.isTTY = false;
      process.env.GUIDE_PROJECT_ROOT = this.root;
      process.env.GUIDE_DB_DIR = this.root;
      await cliMain();
      return { code: 0, stdout: out.join('\n'), stderr: err.join('\n') };
    } catch (caught) {
      if (caught instanceof ExitSignal) {
        const code = caught.code;
        const stdout = out.join('\n');
        const stderr = err.length > 0 ? err.join('\n') : errors.join('\n');
        return { code, stdout, stderr };
      }
      throw caught;
    } finally {
      CLI.argv = prevArgv;
      CLI.stdin = prevStdin;
      CLI.isTTY = prevIsTTY;
      if (prevRoot === undefined) delete process.env.GUIDE_PROJECT_ROOT;
      else process.env.GUIDE_PROJECT_ROOT = prevRoot;
      if (prevDbDir === undefined) delete process.env.GUIDE_DB_DIR;
      else process.env.GUIDE_DB_DIR = prevDbDir;
      console.log = origLog;
      console.error = origError;
      console.warn = origWarn;
    }
  }

  /** One long-lived daemon connection for the board. Lazily resolved, cached, closed by `dispose`. */
  async connect(): Promise<Surreal> {
    if (!this.db) this.db = await this.openDb();
    return this.db;
  }

  /**
   * `GUIDE_ENGINE=mem` is read by every OTHER tracker entry point (index.ts's `connectForCli`),
   * but NOT by `connectDb`: that always resolves a per-root project daemon. So a mem-mode caller
   * on a throwaway root still got a real `surrealkv:` daemon on a temp dir, and `dispose()` only
   * closes the client — MEASURED 2026-09-15: one stranded daemon per run of runtime.test.ts,
   * pinned to a temp store its own teardown had already deleted. Honouring the switch here is
   * what makes mem mean "no daemon"; the extension host never sets it, so it still connects to
   * the project's own daemon.
   */
  private async openDb(): Promise<Surreal> {
    if (process.env.GUIDE_ENGINE === 'mem') return (await createMemDb()).db;
    return connectDb(this.root);
  }

  /** Board tallies straight from the shared connection — no second daemon, no serialization hop. */
  async boardCounts(db: Surreal): Promise<BoardCounts | null> {
    try {
      const c = await counts(db);
      const [unprocessed, triaging] = await Promise.all([
        countUnprocessedMessages(db),
        countTriagingMessages(db),
      ]);
      return {
        open: c.open,
        active: c.active,
        blocked: c.blocked,
        questions: c.questions,
        feedback: c.feedback,
        unprocessed,
        triaging,
        remaining: c.remaining,
        parked: c.parked,
        liveLane: readLiveLane(this.root),
        taskCount: c.remaining,
      };
    } catch {
      return null;
    }
  }

  async dispose(): Promise<void> {
    if (this.db) {
      await this.db.close().catch(() => undefined);
      this.db = null;
    }
  }
}