import { ref } from 'vue';
import type { BoardSlowCheck, HostMessage } from '../shared/protocol.ts';
import { sendTracked } from './bridge.ts';

/** QUEUED SLOW CHECKS, one board row each: an intent out, a `slowChecks` frame back. */
export const slowChecks = ref<BoardSlowCheck[]>([]);

export function loadSlowChecks(): void {
  void sendTracked({ type: 'loadSlowChecks' }).catch(() => {});
}

/** Feed every host frame here. Only a `slowChecks` frame is taken. */
export function acceptSlowChecks(frame: HostMessage): boolean {
  if (frame.type !== 'slowChecks') return false;
  slowChecks.value = frame.checks;
  return true;
}

/** "2m 5s" from queue to now, or to the verdict once settled. */
export function slowCheckElapsed(c: BoardSlowCheck, now: number): string {
  const end = c.state === 'passed' || c.state === 'reopened' ? Date.parse(c.at) : now;
  const s = Math.max(0, Math.floor((end - Date.parse(c.queuedAt)) / 1000));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  return h ? `${h}h ${m}m` : m ? `${m}m ${s % 60}s` : `${s}s`;
}
