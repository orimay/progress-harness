import { ref } from 'vue';
import type { BoardFinishedTask, HostMessage } from '../shared/protocol.ts';
import { sendTracked } from './bridge.ts';

/**
 * EVERY DONE TASK, as the All tasks tab reads it: `loadFinishedTasks` out, a `finishedTasks` frame
 * back. Kept off the snapshot for the reason `activity-history.ts` keeps the past log off it: the
 * snapshot is re-read on every tracker write, and the done history grows without bound.
 */
export type FinishedStatus = 'failed' | 'idle' | 'loaded' | 'loading';

const tasks = ref<BoardFinishedTask[]>([]);
const status = ref<FinishedStatus>('idle');
const failure = ref<null | string>(null);

export const finishedTasks = tasks;
export const finishedTasksStatus = status;
/** The host's own sentence, when `status` is `failed`. */
export const finishedTasksFailure = failure;

/** Whether the rows held include archived ones — the user's opt-in on the All tasks tab. */
export const includeArchived = ref(false);

/** The folder the rows held (or asked for) belong to. */
let heldRoot: null | string = null;

/** Ask for the whole done list (plus archived, when opted in) of folder `root`. The rows on screen
 *  stay until the answer replaces them — unless they are another folder's, which go at once. */
export function loadFinishedTasks(root: null | string): void {
  if (root !== heldRoot) tasks.value = [];
  heldRoot = root;
  status.value = 'loading';
  failure.value = null;
  const archived = includeArchived.value;
  void sendTracked({ type: 'loadFinishedTasks', ...(archived ? { archived } : {}), ...(root ? { root } : {}) }).catch((err: unknown) => {
    status.value = 'failed';
    failure.value = err instanceof Error ? err.message : String(err);
  });
}

/** Feed every host frame here. Only a `finishedTasks` is taken. */
export function acceptFinishedTasks(frame: HostMessage): boolean {
  if (frame.type !== 'finishedTasks') return false;
  // An answer to a request made before the opt-in changed is not the list now asked for.
  if (frame.archived !== includeArchived.value) return true;
  // Nor is an answer read for a folder the board has since switched away from.
  if (frame.root !== heldRoot) return true;
  tasks.value = frame.tasks;
  status.value = 'loaded';
  return true;
}

/** Test seam: back to a tab that has read nothing. */
export function resetFinishedTasks(): void {
  tasks.value = [];
  status.value = 'idle';
  failure.value = null;
  includeArchived.value = false;
  heldRoot = null;
}
