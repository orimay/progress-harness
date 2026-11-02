/**
 * The in-process face of the vendored tracker — the extension host's substitute for the
 * subprocess bridge the harness used to shell out to. Everything `index.ts`'s `main()` did to
 * `process.argv` / `process.stdin` / `process.exit` is injected here instead (see cli-env.ts),
 * and console output is captured so a command answer is exactly as parseable as the CLI's was.
 */

import type { Surreal } from 'surrealdb';
import { format } from 'node:util';
import type { GuideCounts } from '../engine/core.ts';
import { type Caller, CLI, ExitSignal, stdinFrom } from './cli-env.ts';
import { connectDb, sessionIsRoot } from './db/daemon.ts';
import { createMemDb } from './db/engine.ts';
import { countTriagingMessages, countUnprocessedMessages } from './db/messages.ts';
import { counts, type TaskCounts } from './db/tasks.ts';
import { cliMain } from './index.ts';
import { readLiveLane } from './live-lane.ts';

export interface TrackerCommandResult {
  code: number;
  stdout: string;
  stderr: string;
}

/**
 * A transition of the one shared tracker connection.
 *
 * `reconnecting`/`disconnected` come from the driver. `reopened` is this class's own: the cached
 * client was thrown away and a NEW one opened, so every LIVE subscription taken on the old client
 * is dead and its holder has to re-subscribe.
 */
export type LifecycleEvent = 'disconnected' | 'reconnecting' | 'reopened';

export interface BoardCounts extends GuideCounts {
  /** The observed lane while workers run (read off the liveness sentinels). */
  liveLane: null | string;
  taskCount: number;
}

/**
 * Serializes `call`s ACROSS EVERY RUNTIME: the CLI singleton (argv/stdin/env/console) is
 * process-global, so two interleaved invocations would corrupt each other's state — and with one
 * runtime per open folder, a queue per instance would let folder A's command run while
 * `GUIDE_PROJECT_ROOT` still names folder B. Callers (a worker's in-flight step and the host's
 * count reads) queue instead of failing.
 */
let tail: Promise<unknown> = Promise.resolve();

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
  private db: null | Surreal = null;
  /**
   * A cached connection that can no longer carry LIVE queries, even if the driver itself thinks it
   * is fine. MEASURED 2026-09-17: the driver reconnects by default (5 attempts, ~1 min of backoff)
   * and its LIVE subscriptions do NOT survive that — so a laptop that slept left the extension
   * holding a socket that answered reads and never delivered another event. Every board surface
   * and every supervisor lane is event-driven, so the whole harness went quiet with no error line.
   * The driver's own `reconnecting`/`disconnected` events set this, and the next `connect()`
   * builds a NEW client — which the watchers notice, because they key their subscriptions on the
   * client's identity.
   */
  private stale = false;
  /** The client `reviveIfDeauthenticated` last handed out, so it never rebuilds twice in a
   *  row over the same failing probe. Cleared by the first healthy probe. */
  private revived: null | Surreal = null;
  /** Unsubscribes for the lifecycle listeners on the current client. */
  private lifecycle: (() => void)[] = [];
  /** An in-flight `connect()` — two callers racing must not open two daemon clients. */
  private opening: null | Promise<Surreal> = null;
  /**
   * Told about every connection transition, so a dropped socket is a visible line and an actionable
   * event, not silence. `reopened` is the one that matters to a lane: it means a NEW client exists
   * and every LIVE subscription taken on the old one is gone, so whoever held one must re-take it.
   */
  private observers: ((event: LifecycleEvent) => void)[] = [];
  constructor(root: string) {
    this.root = root;
  }

  /** Watch connection transitions. Returns the unsubscribe. */
  observe(listener: (event: LifecycleEvent) => void): () => void {
    this.observers.push(listener);
    return () => {
      this.observers = this.observers.filter(o => o !== listener);
    };
  }

  private emit(event: LifecycleEvent): void {
    for (const observer of this.observers) observer(event);
  }

  /**
   * Run one tracker command (`counts`, `step '<json>'`, `status`, `watch`, …). Returns the exit
   * code and the captured stdout/stderr — the modern, promises-based shape of the subprocess call.
   */
  async call(
    argv: string[],
    stdin = '',
    opts: { caller?: Exclude<Caller, 'agent'> } = {},
  ): Promise<TrackerCommandResult> {
    const caller = opts.caller ?? 'host';
    const result = tail.then(
      () => this.runOne(argv, stdin, caller),
      () => this.runOne(argv, stdin, caller),
    );
    // Swallow the tail's rejection so one failed command does not break the queue itself.
    tail = result.then(
      () => undefined,
      () => undefined,
    );
    return result;
  }

  private async runOne(
    argv: string[],
    stdin: string,
    caller: Caller,
  ): Promise<TrackerCommandResult> {
    const out: string[] = [];
    const err: string[] = [];
    // The whole console OBJECT is swapped, never its methods: VS Code's extension host redefines
    // each console method as a non-configurable accessor with a no-op setter, so `console.log = …`
    // is silently ignored there and every page printed to the host log instead of into `out`.
    // `globalThis.console` itself stays writable. Own data properties on the capture object, so a
    // page that tees `console.log` (step.ts `withVerdictTrailer`) does not hit an inherited no-op
    // setter either.
    const origConsole = globalThis.console;
    const capture = (sink: string[]): PropertyDescriptor => ({
      configurable: true,
      value: (...as: unknown[]) => sink.push(formatArgs(as)),
      writable: true,
    });
    globalThis.console = Object.create(origConsole, {
      error: capture(err),
      log: capture(out),
      warn: capture(err),
    }) as Console;

    const prevArgv = CLI.argv;
    const prevStdin = CLI.stdin;
    const prevIsTTY = CLI.isTTY;
    const prevCaller = CLI.caller;
    const prevRoot = process.env.GUIDE_PROJECT_ROOT;
    const prevDbDir = process.env.GUIDE_DB_DIR;
    const errors: string[] = [];
    try {
      CLI.argv = ['<host>', '<tracker>', ...argv];
      // `step -` reads its payload here; deeper commands that read env use the project root.
      CLI.stdin = stdinFrom(stdin);
      CLI.isTTY = false;
      CLI.caller = caller;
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
      CLI.caller = prevCaller;
      if (prevRoot === undefined) delete process.env.GUIDE_PROJECT_ROOT;
      else process.env.GUIDE_PROJECT_ROOT = prevRoot;
      if (prevDbDir === undefined) delete process.env.GUIDE_DB_DIR;
      else process.env.GUIDE_DB_DIR = prevDbDir;
      globalThis.console = origConsole;
    }
  }

  /**
   * One long-lived daemon connection for the board. Lazily resolved, cached, closed by `dispose` —
   * and REPLACED whenever the cached one stopped being usable (`stale`, above). The replacement is
   * a new object on purpose: `watchBoard` and the supervisors key their LIVE subscriptions on the
   * client identity, so handing back a fresh client is what makes them re-subscribe.
   */
  async connect(): Promise<Surreal> {
    const cached = this.db;
    if (cached && !this.stale && cached.status === 'connected') return cached;
    if (this.opening) return this.opening;
    this.opening = this.reopen(cached).finally(() => {
      this.opening = null;
    });
    return this.opening;
  }

  private async reopen(cached: null | Surreal): Promise<Surreal> {
    const replacing = cached !== null;
    if (cached) {
      this.db = null;
      this.stale = false;
      this.detachLifecycle();
      await cached.close().catch(() => undefined);
    }
    const db = await this.openDb();
    // `reconnecting` fires BEFORE the driver's own retry, and a successful retry still loses the
    // live queries, so both transitions have to invalidate — waiting for `disconnected` alone
    // would keep a silently deaf connection whenever the driver's retry succeeded.
    for (const event of ['reconnecting', 'disconnected'] as const) {
      this.lifecycle.push(
        db.subscribe(event, () => {
          this.stale = true;
          this.emit(event);
        }),
      );
    }
    this.db = db;
    if (replacing) this.emit('reopened');
    return db;
  }

  /**
   * THE BLANK-BOARD RECOVERY — the half that makes the folder-switch workaround unnecessary.
   *
   * `keepRootAuth` stops the root session lapsing; this is what happens when it lapses anyway (a
   * sleeping laptop suspends a 20-minute timer for as long as it likes). Once a session is no
   * longer root, EVERY surface goes quiet at once and nothing brings it back: the reads answer
   * empty with no error, the LIVE SELECTs taken on that session deliver nothing, and the driver
   * reports a perfectly healthy socket — so no `reconnecting`/`disconnected` ever fires and the
   * cached client is handed out unchanged for the rest of the window. That is why switching
   * `.guide` folders and back was the only way out: `setGuideRuntime` was the one path that threw
   * the client away.
   *
   * Called with a board that came back EMPTY, which is the only time the question is worth a
   * query. Answers null when the session is fine — an empty board that really is empty — and
   * otherwise REPLACES the client, which emits `reopened`: the board watch re-takes its LIVE
   * SELECTs and the lanes retry, exactly as they do after a dropped socket.
   *
   * At most ONE rebuild per client. A fresh client that still cannot answer `INFO FOR DB` has
   * something else wrong with it, and rebuilding it again on the next blank read is an endless
   * loop of clients (the `reopened` this emits itself triggers a repaint, which reads again). The
   * latch clears the moment a probe comes back healthy.
   */
  async reviveIfDeauthenticated(db: Surreal): Promise<null | Surreal> {
    if (await sessionIsRoot(db)) {
      this.revived = null;
      return null;
    }
    if (this.revived === db) return null;
    this.stale = true;
    const fresh = await this.connect();
    this.revived = fresh;
    return fresh;
  }

  private detachLifecycle(): void {
    for (const off of this.lifecycle) off();
    this.lifecycle = [];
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

  /**
   * Board tallies straight from the shared connection — no second daemon, no serialization hop.
   *
   * THROWS on a tracker that cannot answer. It used to swallow everything and return null, which
   * the board painted as a healthy, empty project — the exact reading the user reported as "the
   * harness was showing no tasks". `getBoardData` turns the throw into the board's `error`.
   */
  async boardCounts(db: Surreal): Promise<BoardCounts> {
    const c = await counts(db);
    const [unprocessed, triaging] = await Promise.all([
      countUnprocessedMessages(db),
      countTriagingMessages(db),
    ]);
    return this.boardCountsFrom(c, unprocessed, triaging);
  }

  /**
   * The same tallies over figures somebody else read — the board takes all three from ONE
   * transaction (`readBoard`), and only the live lane, which is a file on disk rather than a row,
   * is read here.
   */
  boardCountsFrom(
    c: TaskCounts,
    unprocessed: number,
    triaging: number,
    messages?: { unfulfilled: number; fulfilled: number },
  ): BoardCounts {
    // THE TWO INBOX TILES PARTITION THE QUEUE — they do not overlap.
    //
    // `unprocessed` is every message the tracker has not finished triaging, and a message a triage
    // worker is holding right now is still one of them: the store's own `triaging` set is a SUBSET
    // of it. Painted raw, the board said "Messages to triage 2 — not yet read by a triage worker"
    // and "Being triaged 1" about the SAME two rows, so the inbox read 3 messages deep when two
    // existed (user report, 2026-09-20). Held ones are subtracted here, at the board's fold, and
    // nowhere else: `UNPROCESSED_COUNT_QUERY` still answers the whole set for the lane gates
    // (`takeover.ts`) and the CLI status line, which mean "is the queue drained", not "what is
    // waiting". `max(0, …)` because the two tallies, though taken in one transaction today, are
    // two queries — a negative tile is the one reading that could never be true.
    const waiting = Math.max(0, unprocessed - triaging);
    return {
      open: c.open,
      active: c.active,
      // WAS MISSING. `BoardCounts.validating` is optional, so dropping it type-checked, and the
      // "Being checked" tile printed `—` ("not read") for every board ever painted.
      validating: c.validating,
      blocked: c.blocked,
      questions: c.questions,
      feedback: c.feedback,
      unprocessed: waiting,
      triaging,
      remaining: c.remaining,
      parked: c.parked,
      // All-time, straight off the tally. The board derives its per-session "finished" figure from
      // the rises in this number rather than asking the tracker a second, time-windowed question.
      done: c.done,
      ...messages,
      liveLane: readLiveLane(this.root),
      taskCount: c.remaining,
    };
  }

  async dispose(): Promise<void> {
    this.detachLifecycle();
    if (this.db) {
      await this.db.close().catch(() => undefined);
      this.db = null;
    }
  }
}
