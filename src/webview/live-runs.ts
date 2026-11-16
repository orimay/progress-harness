import { ref } from 'vue';
import type { BoardLiveRun, HostMessage } from '../shared/protocol.ts';
import { sendTracked } from './bridge.ts';

/** LIVE CHECK RUNS, one board row each: an intent out, a `liveRuns` frame back. */
export const liveRuns = ref<BoardLiveRun[]>([]);

export function loadLiveRuns(): void {
  void sendTracked({ type: 'loadLiveRuns' }).catch(() => {});
}

export function controlLiveRun(pid: number, word: 'overrule' | 'stop'): void {
  void sendTracked({ type: 'controlLiveRun', pid, word }).catch(() => {});
}

/** Feed every host frame here. Only a `liveRuns` frame is taken. */
export function acceptLiveRuns(frame: HostMessage): boolean {
  if (frame.type !== 'liveRuns') return false;
  liveRuns.value = frame.runs;
  return true;
}
