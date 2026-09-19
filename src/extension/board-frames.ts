import { diffSnapshots } from '../shared/board-delta.ts';
import type { BoardSnapshot, HostMessage } from '../shared/protocol.ts';

/**
 * WHAT ONE WEBVIEW IS SENT WHEN THE BOARD MOVES.
 *
 * Per webview, because the panel and the activity-bar view are two readers at two points in the
 * stream: one opened a minute ago, one opened just now, and a patch is only meaningful against the
 * frame the READER last applied. Sharing a version counter between them would send one of them a
 * patch onto a base it never had.
 *
 * The rules are short:
 *   - no baseline (first frame, or after `reset`) → a FULL snapshot, so a new or resynced reader
 *     starts from something whole;
 *   - otherwise → a patch carrying only what moved (`diffSnapshots`);
 *   - nothing moved → NO frame at all. A repaint that repaints nothing is pure cost, and the live
 *     subscription produces a great many of them.
 *
 * Every frame carries the next `version`, whether it is full or a patch, which is what lets the
 * webview notice a lost one.
 */
export interface FrameSender {
  /** The frame for this snapshot, or null when it is identical to what this webview already has. */
  next: (snapshot: BoardSnapshot) => HostMessage | null;
  /** Forget the baseline: the next frame will be a full snapshot. Boot, resubscribe, resync. */
  reset: () => void;
}

export function createFrameSender(): FrameSender {
  let sent: BoardSnapshot | null = null;
  let version = 0;
  return {
    next: snapshot => {
      if (!sent) {
        sent = snapshot;
        return { type: 'snapshot', payload: snapshot, version: ++version };
      }
      const delta = diffSnapshots(sent, snapshot);
      if (!delta) return null;
      sent = snapshot;
      return { type: 'patch', version: ++version, delta };
    },
    reset: () => {
      sent = null;
    },
  };
}
