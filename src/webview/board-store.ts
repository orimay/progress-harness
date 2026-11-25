import { computed, type ComputedRef, ref, shallowRef } from 'vue';
import type { BoardSnapshot, HostMessage, WebviewIntentBody } from '../shared/protocol.ts';
import { applyDelta } from '../shared/board-delta.ts';
import { EMPTY_BOARD } from '../shared/empty-board.ts';
import { reportIntentFailure, sendTracked } from './bridge.ts';
import { controlKeyFor, resetInFlight, trackInFlight } from './in-flight.ts';
import { type Optimistic, confirmedMove, optimisticFor } from './optimistic.ts';

/**
 * THE BOARD AS PAINTED = the last snapshot the host sent, plus the changes the user has made that
 * it has not answered yet.
 *
 * Two halves, deliberately kept apart: `server` is replaced wholesale by every snapshot (it is the
 * truth and nothing here may edit it), and `ops` are the in-flight optimistic changes, folded over
 * it in the order they were made. An op lives from the CONFIRM — or, for a non-confirmed intent,
 * from the click — until its intent is acked or refused — never longer, so a board left alone
 * always converges on what the host says.
 *
 * A plain module rather than Pinia: this is one snapshot and a short list, and Pinia Colada — the
 * thing actually worth adopting for it — earns its keep only once reads are split per domain,
 * where its mutation/rollback API would replace this fold.
 */
let nextOpId = 1;

const server = shallowRef<BoardSnapshot>(EMPTY_BOARD);
const ops = ref<{ apply: Optimistic; id: number }[]>([]);

/** What every tab renders. Never the raw server snapshot. */
export const board: ComputedRef<BoardSnapshot> = computed(() =>
  ops.value.reduce<BoardSnapshot>((snapshot, op) => op.apply(snapshot), server.value),
);

/** How many optimistic changes are on screen but not yet confirmed. */
export const pendingOps: ComputedRef<number> = computed(() => ops.value.length);

/**
 * THE LAST READ OF EVERY FOLDER this window has shown, kept current by every frame (msg:jmwqqf6hm7q5jheai7pb):
 * a switch back to a folder paints its own latest numbers at once, while the host reads it again.
 * Only real reads land here — a still-reading or failed frame is not a folder's data.
 */
const byRoot = shallowRef<ReadonlyMap<string, BoardSnapshot>>(new Map());

function remember(snapshot: BoardSnapshot): void {
  if (!snapshot.root || snapshot.trackerPending || !snapshot.connected || snapshot.error) return;
  const next = new Map(byRoot.value);
  next.set(snapshot.root, snapshot);
  byRoot.value = next;
}

/** The latest read of `root`, reactive; undefined until that folder has been read once. */
export function folderSnapshot(root: string): BoardSnapshot | undefined {
  return byRoot.value.get(root);
}

/** A background folder's read (`folderBoard`): kept for an instant switch, never painted. */
export function rememberFolder(frame: HostMessage): void {
  if (frame.type === 'folderBoard') remember(frame.payload);
}

export function applySnapshot(snapshot: BoardSnapshot): void {
  server.value = snapshot;
  remember(snapshot);
}

/** The version of the last frame folded in; 0 = no baseline, so no patch can be applied yet. */
let lastVersion = 0;
/** One resync request at a time — a lost frame must not turn into a request per frame after it. */
let awaitingResync = false;

/**
 * Fold ONE FRAME from the host into the server snapshot.
 *
 * A full snapshot replaces it. A patch is folded onto it — but only when its version is exactly one
 * past the frame this webview last applied. Anything else means a frame was lost (a webview that
 * was hidden and torn down mid-stream, a dropped `postMessage`), and folding a patch onto the wrong
 * base would leave the board quietly wrong, which is worse than a moment's stale paint: the webview
 * asks for a whole board instead and keeps painting the old one until it arrives.
 *
 * Returns whether the board now holds fresh data, which is what tells the caller it has booted.
 */
export function applyFrame(frame: HostMessage): boolean {
  if (frame.type === 'snapshot') {
    server.value = frame.payload;
    remember(frame.payload);
    lastVersion = frame.version ?? 0;
    awaitingResync = false;
    return true;
  }
  if (frame.type !== 'patch') return false;
  if (lastVersion === 0 || frame.version !== lastVersion + 1) {
    if (!awaitingResync) {
      awaitingResync = true;
      send({ type: 'resubscribe' });
    }
    return false;
  }
  server.value = applyDelta(server.value, frame.delta);
  remember(server.value);
  lastVersion = frame.version;
  return true;
}

/** Test seam: back to a board that has heard nothing. */
export function resetBoard(): void {
  server.value = EMPTY_BOARD;
  byRoot.value = new Map();
  ops.value = [];
  resetInFlight();
  lastVersion = 0;
  awaitingResync = false;
}

/**
 * Send an intent and show its effect at once — BOTH halves of it.
 *
 * The control that sent it is marked busy for as long as the host has not answered (`in-flight.ts`
 * keys that by control, so only the pressed one goes quiet), and where the outcome is predictable
 * the change is also painted immediately.
 *
 * The op is dropped on BOTH outcomes, and dropping it is the whole rollback: the fold stops being
 * applied and what remains is the server's own state. A failure additionally reaches the error
 * banner through `bridge.onIntentFailure`, because a row silently sliding back reads as a bug
 * rather than as a refusal.
 */
export function sendIntent(intent: WebviewIntentBody): Promise<void> {
  return trackInFlight(controlKeyFor(intent), () => {
    const apply = optimisticFor(intent);
    if (!apply) return sendTracked(intent);
    const id = nextOpId++;
    const drop = () => {
      ops.value = ops.value.filter(op => op.id !== id);
    };
    // A CONFIRMED task button paints only once the user has said yes: the row must not move on the
    // press, only on the host's `confirmed` frame. Everything else paints on the press, as before.
    if (confirmedMove(intent)) {
      const pending = sendTracked(intent, {
        onConfirm: () => {
          if (ops.value.some(op => op.id === id)) return;
          ops.value = [...ops.value, { id, apply }];
        },
      });
      return pending.then(drop, (err: unknown) => {
        drop();
        throw err;
      });
    }
    ops.value = [...ops.value, { id, apply }];
    return sendTracked(intent).then(drop, (err: unknown) => {
      drop();
      throw err;
    });
  });
}

/**
 * The fire-and-forget shape every tab is written against (`props.send`). Optimistic where the
 * intent allows it, and a refusal still reaches the banner rather than being swallowed.
 */
export function send(intent: WebviewIntentBody): void {
  void sendIntent(intent).catch(reportIntentFailure);
}

/**
 * NEVER LOSE TYPED WORDS. A box that files something empties at once — that is the responsiveness
 * — but if the host refuses, the words go BACK IN THE BOX, verbatim, not into an error toast the
 * user would have to retype from. The refusal still reaches the banner beside them.
 */
export function sendTyped(
  intent: WebviewIntentBody,
  typed: string,
  restore: (text: string) => void,
): void {
  void sendIntent(intent).catch((err: unknown) => {
    restore(typed);
    reportIntentFailure(err);
  });
}
