import { ref, type Ref } from 'vue';
import type { WebviewIntentBody } from '../shared/protocol.ts';

/**
 * WHAT THE CAPTURE BOX SHOWS BETWEEN THE CLICK AND THE TRACKER.
 *
 * A capture does NOT create a task — it queues a MESSAGE, and a triage worker later turns that
 * into a task with its own id, title and acceptance criteria (see `capture-message` in the host).
 * So the optimistic row here is deliberately not a fake task row: painting one would promise an id
 * and a title the tracker never produces, and the reader would watch "their" task be renamed and
 * renumbered minutes later. What it paints is exactly what IS true the instant the words are sent:
 * these words are queued for triage.
 *
 * The row stays for a moment AFTER the host acks rather than vanishing on it, because the thing it
 * becomes — a bump in the "unprocessed" tile — is a number somewhere else on screen, and a row
 * that disappears the moment the words leave the box reads as the click not landing.
 *
 * A refusal takes the row away and hands the words BACK to the caller, which puts them in the box:
 * captured text is the reader's own writing and must never be lost to a failed write.
 */
export const FILED_LINGER_MS = 6_000;

export interface CaptureEntry {
  id: number;
  words: string;
  /** The folder the words were typed in. The row is shown under that folder's tab only. */
  root: string;
  /** True once the host has acked: the words are in the tracker, waiting for triage. */
  filed: boolean;
}

export interface CaptureQueue {
  entries: Ref<CaptureEntry[]>;
  /** Files one capture. `restore` is called with the words if the host refuses it. */
  file: (intent: WebviewIntentBody & { ask: string; root?: string }, restore: (words: string) => void) => void;
}

export function createCaptureQueue(deps: {
  send: (intent: WebviewIntentBody) => Promise<void>;
  onFailure: (err: unknown) => void;
  schedule?: (fn: () => void, ms: number) => void;
}): CaptureQueue {
  const entries = ref<CaptureEntry[]>([]);
  const schedule = deps.schedule ?? ((fn, ms) => void setTimeout(fn, ms));
  let nextId = 0;

  const drop = (id: number) => {
    entries.value = entries.value.filter(e => e.id !== id);
  };

  const file: CaptureQueue['file'] = (intent, restore) => {
    const id = ++nextId;
    entries.value = [...entries.value, { id, words: intent.ask, root: intent.root ?? '', filed: false }];
    deps.send(intent).then(
      () => {
        entries.value = entries.value.map(e => (e.id === id ? { ...e, filed: true } : e));
        schedule(() => {
          drop(id);
        }, FILED_LINGER_MS);
      },
      (err: unknown) => {
        drop(id);
        restore(intent.ask);
        deps.onFailure(err);
      },
    );
  };

  return { entries, file };
}
