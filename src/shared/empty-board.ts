import { type BoardCounts, type BoardSnapshot, LanePhase } from './protocol.ts';

/**
 * WHAT THE BOARD IS ALLOWED TO CLAIM BEFORE IT HAS READ ANYTHING.
 *
 * Both ends need this shape — the webview paints it for the frames between mount and the first
 * snapshot, and the host sends it when its own cold-open read times out — and they were written
 * separately, which is how the webview ended up claiming `paused: false` (so every window opened
 * showing a **Pause** button for a lane that is stopped, since `paused-default.ts` starts every
 * window stopped) over `counts: { open: 0, … }` (the zeros-over-a-full-tracker claim that was
 * fixed in the host on 2026-09-17 and re-introduced here).
 *
 * The rule both ends follow: an unknown number is `null`, never 0 — the tiles print `—` for null
 * and say "Not read" — and an unknown lane is stopped, because stopped is the only state a window
 * can be in before someone presses Continue.
 */
export const UNREAD_COUNTS: BoardCounts = {
  open: null,
  active: null,
  validating: null,
  blocked: null,
  remaining: null,
  parked: null,
  questions: null,
  // Not null, and not a read: this one counts worker RETURNS in this window, which the host owns
  // and the webview has seen none of yet. Zero here is true, unlike every number above it.
  doneSession: 0,
  triaging: null,
  unprocessed: null,
  unfulfilled: null,
  fulfilledSession: 0,
};

export const EMPTY_BOARD: BoardSnapshot = {
  connected: false,
  projectDir: null,
  counts: UNREAD_COUNTS,
  tasks: [],
  questions: [],
  notes: [],
  findings: [],
  agents: [],
  activity: [],
  lane: {
    paused: true,
    finishing: false,
    task: LanePhase.paused,
    triage: LanePhase.paused,
    validate: LanePhase.paused,
    waitingAgent: null,
  },
};
