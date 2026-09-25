import { ref } from 'vue';
import type { BoardTask, HostMessage } from '../shared/protocol.ts';
import { sendTracked } from './bridge.ts';

/**
 * A TASK A LINK OPENED THAT THE SNAPSHOT DOES NOT CARRY.
 *
 * User note `dxd4d5dc`: _"if I go there by a link, the task shows up regardless of whether it's
 * filtered in, we just get it and show to the user"_. The snapshot holds live tasks only, so a link
 * to a done or archived one used to land on nothing. That one task is fetched in full —
 * `loadTask` out, a `task` frame back — and the Tasks tab paints it.
 */
export type LinkedTaskState =
  | { status: 'failed'; message: string }
  | { status: 'loading' }
  | { status: 'ready'; task: BoardTask };

const states = ref<Record<string, LinkedTaskState>>({});

export function linkedTaskState(id: string): LinkedTaskState | undefined {
  return states.value[id];
}

/**
 * Ask for one task. Asked again on every navigation to it, so a task that changed since the last
 * look is not painted stale; the row already held stays on screen until the answer replaces it.
 */
export function requestLinkedTask(id: string): void {
  if (states.value[id]?.status !== 'ready') set(id, { status: 'loading' });
  void sendTracked({ type: 'loadTask', taskId: id }).catch((err: unknown) => {
    set(id, { status: 'failed', message: err instanceof Error ? err.message : String(err) });
  });
}

/** Feed every host frame here. Only a `task` is taken. */
export function acceptLinkedTask(frame: HostMessage): boolean {
  if (frame.type !== 'task') return false;
  set(frame.task.id, { status: 'ready', task: frame.task });
  return true;
}

/** Test seam: back to a board that has fetched nothing. */
export function resetLinkedTasks(): void {
  states.value = {};
}

function set(id: string, state: LinkedTaskState): void {
  states.value = { ...states.value, [id]: state };
}
