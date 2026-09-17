/**
 * The board's push side, made safe against its own callers.
 *
 * Every act that touches the board — a webview intent, a worker update, a lane transition, a
 * settings write, a LIVE SELECT event — ends in "read the tracker fresh and repaint". Without an
 * interlock that is a race: two `buildSnapshot` reads running concurrently can finish out of
 * order, and the OLDER one posting last paints the board a stale picture until the next write.
 *
 * This is a run-to-completion pump with a LATEST-WINS coalescing rule: never two runs at once, and
 * a request made while one is in flight is folded into exactly one follow-up that reads the newest
 * state. Any state written after a run started is therefore guaranteed to land on the board —
 * either in that run, or in the one follow-up the write coalesced into. This is the "plain SELECT
 * feeding the reactive variable" half: `buildSnapshot` is the SELECT, `snapshot.value` in the
 * webview is the variable, and the pump makes LIVE events and direct calls indistinguishable
 * downstream (both just "repaint now").
 */
export type SnapshotRun = () => Promise<void>;

export interface SnapshotPusher {
  /** Request a repaint. Resolves when the requested state has drained: immediately when nothing is
   *  in flight, or after the latest-wins follow-up when this call arrived during a running one. */
  push: () => Promise<void>;
}

export function createSnapshotPusher(run: SnapshotRun): SnapshotPusher {
  let inflight = false;
  let pending = false;
  // The whole current cascade — a coalesced push resolves only when the cascade settles, so a
  // caller that awaited `push` knows the state it requested actually landed and was painted.
  let tail: Promise<void> = Promise.resolve();

  const pump = async (): Promise<void> => {
    inflight = true;
    try {
      await run();
    } finally {
      inflight = false;
    }
    // A request that arrived while we were running becomes ONE follow-up reading the newest state.
    // The synchronous check means no request can slip between "not inflight" and "check" — a call
    // landing here goes straight into `pending`.
    if (pending) {
      pending = false;
      await pump();
    }
  };

  return {
    push: (): Promise<void> => {
      if (inflight) {
        pending = true;
        return tail;
      }
      tail = pump();
      return tail;
    },
  };
}
