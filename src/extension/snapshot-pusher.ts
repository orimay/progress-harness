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
 *
 * WHY EVERY RUN IS A FULL READ, NOT A PATCH (decided 2026-09-26, kept on purpose):
 * - The board is mostly DERIVED from the whole set: `readBoard` folds the counts, the next pick,
 *   each task's children and blockers, and its origins across all rows. A LIVE event carries one
 *   row. Patching a host-side cache means re-deriving those folds outside the tracker, a second
 *   definition that drifts from the tracker's own (the same reason `getBoardData` reads the
 *   lane's pick instead of guessing it).
 * - One read is one transaction, so every number and list on the board describes the same instant.
 *   A cache fed by LIVE events has no such guarantee, and a missed event (reconnect, a revived
 *   session) leaves it quietly wrong until something forces a full read anyway.
 * - What it costs is already capped: live pushes are debounced (`LIVE_PUSH_DEBOUNCE_MS`) and this
 *   pump runs at most one read plus one follow-up. The WIRE is already incremental: the frame
 *   sender diffs snapshots into patches and the webview folds them in (`applyFrame`).
 * Revisit only if a measured steady-state read is slow enough to lag the board. The only timings
 * logged so far are cold-start reads (`STARTUP ... readBoard returned`).
 */
/** `queuedMs`: how long the oldest push this run covers waited before the run started. */
export type SnapshotRun = (info: { queuedMs: number }) => Promise<void>;

export interface SnapshotPusher {
  /** Request a repaint. Resolves when the ONE run that reads the requested state has landed: the run
   *  started now when nothing is in flight, or the follow-up when this call arrived during a run.
   *  Never the whole cascade — on a busy board pushes keep arriving during every read, and a caller
   *  waiting for the pump to go quiet (every board intent's ack does) waits for as long as workers
   *  keep writing. USER REPORT, 2026-10-01: "the board did not answer within 35s" on a healthy
   *  tracker. */
  push: () => Promise<void>;
}

/**
 * `key` names the folder a push reads (read at push time). Each folder has its own pump: a push for
 * the folder just switched to starts at once instead of waiting behind the left folder's read
 * (68-86 s after a reload, 2026-11-03). The left folder's late read is dropped by `mayPaint`.
 */
export function createSnapshotPusher(run: SnapshotRun, key: () => string = () => ''): SnapshotPusher {
  const pumps = new Map<string, () => Promise<void>>();
  return {
    push: () => {
      const k = key();
      let pump = pumps.get(k);
      if (!pump) {
        pump = createPump(run);
        pumps.set(k, pump);
      }
      return pump();
    },
  };
}

function createPump(run: SnapshotRun): () => Promise<void> {
  let inflight = false;
  // The follow-up every push made during the current run shares; started the moment that run ends.
  let followUp: undefined | { promise: Promise<void>; start: () => void; at: number };

  const start = (at: number): Promise<void> => {
    inflight = true;
    return (async () => {
      try {
        await run({ queuedMs: Date.now() - at });
      } finally {
        inflight = false;
        // Synchronously, so no push can slip between "not inflight" and the follow-up starting.
        const next = followUp;
        followUp = undefined;
        next?.start();
      }
    })();
  };

  return (): Promise<void> => {
    if (!inflight) return start(Date.now());
    if (!followUp) {
      let begin!: () => void;
      const at = Date.now();
      const promise = new Promise<void>((resolve, reject) => {
        begin = () => {
          start(at).then(resolve, reject);
        };
      });
      followUp = { promise, start: begin, at };
    }
    return followUp.promise;
  };
}
