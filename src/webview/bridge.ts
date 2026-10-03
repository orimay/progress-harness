import type { HostMessage, WebviewIntentBody } from '../shared/protocol.ts';
import { createPendingTracker, IntentTimeout, type PendingHooks, TaskGone } from './pending.ts';
import { plain } from './plain.ts';

declare const acquireVsCodeApi: () => {
  postMessage(msg: WebviewIntentBody & { id: string }): void;
};

const vscode = acquireVsCodeApi();

/** `unanswered`: no answer came at all (`IntentTimeout`) — not a refusal, and nothing about the
 *  tracker's health is known from it. */
const failureListeners = new Set<(message: string, unanswered: boolean) => void>();

const tracker = createPendingTracker({
  post: msg => {
    vscode.postMessage(plain(msg));
  },
});

/**
 * Send and AWAIT — for a caller that wants to know, e.g. to keep its own control disabled, to
 * un-do an optimistic change, or to put the user's typed words back in the box it emptied.
 * `hooks.onConfirm` runs when the host posts `confirmed` for this intent (the user picked the
 * modal's label) — so an optimistic change backs onto the confirmation, not the press.
 */
export function sendTracked(intent: WebviewIntentBody, hooks?: PendingHooks): Promise<void> {
  return tracker.send(intent, hooks);
}

/**
 * Send and forget — the shape every tab is written against (`props.send`). It is still tracked
 * underneath: a refusal reaches the banner through `onIntentFailure` rather than being swallowed,
 * which is what the host's old untracked `error` frame used to do for these.
 */
export function send(intent: WebviewIntentBody): void {
  void sendTracked(intent).catch(reportIntentFailure);
}

/** Put a refusal in front of the user. The board store calls this for the sends it owns. */
export function reportIntentFailure(err: unknown): void {
  // The tracker is fine; the row was stale, and the re-read the host sends removes it.
  if (err instanceof TaskGone) return;
  const message = err instanceof Error ? err.message : String(err);
  const unanswered = err instanceof IntentTimeout;
  for (const listener of failureListeners) listener(message, unanswered);
}

/** Feed EVERY host message here so acks settle their promises. Non-ack frames are ignored. */
export function acceptHostMessage(msg: HostMessage): boolean {
  return tracker.accept(msg);
}

/** How many untracked-by-the-caller writes are still in flight. */
export function pendingCount(): number {
  return tracker.pendingCount();
}

export function onIntentFailure(listener: (message: string, unanswered: boolean) => void): void {
  failureListeners.add(listener);
}
