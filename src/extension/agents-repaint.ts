import type { BoardAgent, BoardSnapshot } from '../shared/protocol.ts';

/**
 * WORKERS REPAINT WITHOUT THE TRACKER. Worker state lives in this host, and a full board read can
 * take over a minute on a loaded machine (68–86 s after a reload, 2026-11-03): the flow kept a
 * finished triage run and missed the adopted task and validate runs for that whole time. The last
 * board, with this moment's workers, is sent at once; `null` when there is no board of that folder.
 */
export function withLiveAgents(
  last: BoardSnapshot | undefined,
  root: string,
  agents: BoardAgent[],
): BoardSnapshot | null {
  if (!last || last.root !== root) return null;
  return { ...last, agents };
}
