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

/** Nothing may stay pending forever. The tracker's own `step` budget is 30s (see the host's
 *  `runGuide` calls); past that the answer is not coming and the caller has to un-stick its UI. */
export const PENDING_TIMEOUT_MS = 35_000;

export class IntentTimeout extends Error {
  constructor(readonly intent: string) {
    super(`the board did not answer within ${Math.round(PENDING_TIMEOUT_MS / 1000)}s`);
  }
}

export interface PendingTracker {
  /** Send an intent and resolve when the host says it landed; reject with the tracker's own words
   *  when it refused, or `IntentTimeout` when no answer arrives at all. */
  send: (intent: WebviewIntentBody) => Promise<void>;
  /** Feed every host message in; non-ack frames are ignored. True = this frame was an ack. */
  accept: (msg: HostMessage) => boolean;
  /** How many intents are still unanswered — what "saving…" is painted from. */
  pendingCount: () => number;
}

export interface TrackerOptions {
  post: (intent: WebviewIntentBody & { id: string }) => void;
  mintId?: () => string;
  /** Test seam; `setTimeout` in the browser. */
  schedule?: (fn: () => void, ms: number) => unknown;
  cancel?: (handle: unknown) => void;
  onChange?: () => void;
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
    { reject: (err: Error) => void; resolve: () => void; timer: unknown }
  >();

  const settle = (id: string, err?: Error): boolean => {
    const entry = waiting.get(id);
    // An ack for an id we are not waiting on is not an error: a reload, a second board surface or
    // a duplicate frame can all produce one, and there is nothing to correct.
    if (!entry) return false;
    waiting.delete(id);
    cancel(entry.timer);
    if (err) entry.reject(err);
    else entry.resolve();
    opts.onChange?.();
    return true;
  };

  return {
    send: (intent: WebviewIntentBody): Promise<void> => {
      const id = mintId();
      return new Promise<void>((resolve, reject) => {
        const timer = schedule(() => {
          settle(id, new IntentTimeout(intent.type));
        }, PENDING_TIMEOUT_MS);
        waiting.set(id, { resolve, reject, timer });
        opts.onChange?.();
        // Posting LAST: a host that answers synchronously (or a fake that does, in a test) must
        // find the entry already registered, or its ack is dropped as unknown.
        opts.post({ ...intent, id });
      });
    },
    accept: (msg: HostMessage): boolean => {
      if (msg.type === 'intentSettled') return settle(msg.id);
      if (msg.type === 'intentFailed') return settle(msg.id, new Error(msg.message));
      return false;
    },
    pendingCount: () => waiting.size,
  };
}
