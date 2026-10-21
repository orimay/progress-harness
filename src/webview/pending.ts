import type { HostMessage, WebviewIntentBody } from '../shared/protocol.ts';

/**
 * ONE INTENT, AWAITED — the webview half of the ack protocol.
 *
 * `postMessage` is one-way, so an intent is turned into a promise here: it is registered under the
 * id the host echoes back, and settled by `intentSettled` / `intentFailed`. That promise is what
 * everything responsive is built on — a control can disable itself while its own write is in
 * flight, and an optimistic change knows when to be dropped or rolled back.
 *
 * Kept free of `vscode` and of Vue so it can be tested as what it is: a correlation table.
 */

/** How long the host has to say it HAS the intent (`intentReceived`). Past this it is not there:
 *  the caller has to un-stick its UI. A late answer is still honoured (`onLate`). */
export const PENDING_TIMEOUT_MS = 35_000;

/** Nothing may stay pending forever, received or not. Once received, the ack waits for the write
 *  (30s, some `runGuide` calls 60s or 120s), the board read after it and any modal the intent
 *  opens — this is only the floor for a host promise that never ends. */
export const WORKING_TIMEOUT_MS = 5 * 60_000;

export class IntentTimeout extends Error {
  constructor(
    readonly intent: string,
    /** The id the host echoes — a late answer to it retires this timeout. */
    readonly id: string,
    /** Set: the host had the intent and did not finish it; unset: it never said it had it. */
    received = false,
  ) {
    super(
      received
        ? `the extension host has not finished it within ${Math.round(WORKING_TIMEOUT_MS / 60_000)} min`
        : `no answer from the extension host within ${Math.round(PENDING_TIMEOUT_MS / 1000)}s`,
    );
  }
}

/** The intent named a task the tracker does not hold (`intentFailed.taskGone`). */
export class TaskGone extends Error {}

export interface PendingTracker {
  /** Send an intent and resolve when the host says it landed; reject with the tracker's own words
   *  when it refused, or `IntentTimeout` when no answer arrives at all. `hooks.onConfirm` fires if
   *  and when the host posts `confirmed` for this intent — the user picked the modal's label, so a
   *  caller applies the intent's optimistic effect only then, never on the press. */
  send: (intent: WebviewIntentBody, hooks?: PendingHooks) => Promise<void>;
  /** Feed every host message in; non-ack frames are ignored. True = this frame was an ack or a
   *  confirmation. */
  accept: (msg: HostMessage) => boolean;
  /** How many intents are still unanswered — what "saving…" is painted from. */
  pendingCount: () => number;
}

/** Per-send hooks, keyed off the host's own frames so the webview and the host agree on timing. */
export interface PendingHooks {
  onConfirm?: () => void;
}

export interface TrackerOptions {
  post: (intent: WebviewIntentBody & { id: string }) => void;
  mintId?: () => string;
  /** Test seam; `setTimeout` in the browser. */
  schedule?: (fn: () => void, ms: number) => unknown;
  cancel?: (handle: unknown) => void;
  onChange?: () => void;
  /** The host answered intent `id` after it timed out. `err` set = it refused. */
  onLate?: (id: string, err?: Error) => void;
}

export function createPendingTracker(opts: TrackerOptions): PendingTracker {
  const schedule = opts.schedule ?? ((fn, ms) => setTimeout(fn, ms));
  const cancel =
    opts.cancel ??
    ((h: unknown) => {
      clearTimeout(h as ReturnType<typeof setTimeout>);
    });
  const mintId = opts.mintId ?? (() => crypto.randomUUID());
  const waiting = new Map<
    string,
    {
      reject: (err: Error) => void;
      resolve: () => void;
      timer: unknown;
      intent: string;
      onConfirm?: () => void;
    }
  >();
  /** Ids settled as `IntentTimeout`: the host may still answer them, and that answer retires the
   *  "No answer yet" the timeout put up. */
  const timedOut = new Set<string>();

  const settle = (id: string, err?: Error): boolean => {
    const entry = waiting.get(id);
    if (!entry && timedOut.delete(id)) {
      opts.onLate?.(id, err);
      return true;
    }
    // An ack for an id we are not waiting on is not an error: a reload, a second board surface or
    // a duplicate frame can all produce one, and there is nothing to correct.
    if (!entry) return false;
    waiting.delete(id);
    cancel(entry.timer);
    if (err instanceof IntentTimeout) timedOut.add(id);
    if (err) entry.reject(err);
    else entry.resolve();
    opts.onChange?.();
    return true;
  };

  /** The user confirmed the modal for one in-flight intent: run its hook, do NOT settle — the ack
   *  that decides the write's outcome still has to arrive. Unknown ids are a no-op, like acks. */
  const confirm = (id: string): boolean => {
    const entry = waiting.get(id);
    if (!entry) return false;
    entry.onConfirm?.();
    return true;
  };

  /** The host has the intent: the 35s "is it there" clock gives way to the long one. */
  const received = (id: string): boolean => {
    const entry = waiting.get(id);
    if (!entry) return false;
    cancel(entry.timer);
    entry.timer = schedule(() => {
      settle(id, new IntentTimeout(entry.intent, id, true));
    }, WORKING_TIMEOUT_MS);
    return true;
  };

  return {
    send: (intent: WebviewIntentBody, hooks?: PendingHooks): Promise<void> => {
      const id = mintId();
      return new Promise<void>((resolve, reject) => {
        const timer = schedule(() => {
          settle(id, new IntentTimeout(intent.type, id));
        }, PENDING_TIMEOUT_MS);
        waiting.set(id, { resolve, reject, timer, intent: intent.type, onConfirm: hooks?.onConfirm });
        opts.onChange?.();
        // Posting LAST: a host that answers synchronously (or a fake that does, in a test) must
        // find the entry already registered, or its ack is dropped as unknown.
        opts.post({ ...intent, id });
      });
    },
    accept: (msg: HostMessage): boolean => {
      if (msg.type === 'intentSettled') return settle(msg.id);
      if (msg.type === 'intentFailed')
        return settle(msg.id, msg.taskGone ? new TaskGone(msg.message) : new Error(msg.message));
      if (msg.type === 'confirmed') return confirm(msg.id);
      if (msg.type === 'intentReceived') return received(msg.id);
      return false;
    },
    pendingCount: () => waiting.size,
  };
}
