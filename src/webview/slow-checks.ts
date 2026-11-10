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

/** "2m 5s": the run's own time once settled, else from queue to now. */
export function slowCheckElapsed(c: BoardSlowCheck, now: number): string {
  const settled = c.state === 'passed' || c.state === 'reopened';
  const ms = settled && c.runMs !== undefined ? c.runMs : (settled ? Date.parse(c.at) : now) - Date.parse(c.queuedAt);
  const s = Math.max(0, Math.floor(ms / 1000));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  return h ? `${h}h ${m}m` : m ? `${m}m ${s % 60}s` : `${s}s`;
}
