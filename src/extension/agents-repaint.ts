import type { BoardAgent, BoardSnapshot } from '../shared/protocol.ts';

/**
 * WORKERS REPAINT WITHOUT THE TRACKER. Worker state lives in this host, and a full board read can
 * take over a minute on a loaded machine (68–86 s after a reload, 2026-11-03): the flow kept a
 * finished triage run and missed the adopted task and validate runs for that whole time. The last
 * board, with this moment's workers, is sent at once. With no board of this folder read yet (the
 * reload itself, 2026-11-06: workers taken over at activation, no flow row until the first read)
 * the not-yet-read frame `pending` carries them.
 */
export function withLiveAgents(
  last: BoardSnapshot | undefined,
  root: string,
  agents: BoardAgent[],
  pending: BoardSnapshot,
): BoardSnapshot {
  return { ...(last?.root === root ? last : pending), agents };
}
