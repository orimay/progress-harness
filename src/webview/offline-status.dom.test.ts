// @vitest-environment happy-dom
import { cleanup, render } from '@testing-library/vue';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { BoardAgent, LaneState } from '../shared/protocol.ts';
import { LanePhase } from '../shared/protocol.ts';
import { EMPTY_BOARD } from '../shared/empty-board.ts';
import { boardReady } from './boot.ts';
import RightNowPanel from './components/RightNowPanel.vue';

/**
 * INTERNET DOWN: THE BOARD SAYS OFFLINE, NOT ERROR. User report 2026-10-26. While the model API is
 * unreachable each lane retries runs that die at once; the panel's head line says so instead of
 * "workers running" over a worker that is about to fail the same way.
 */

beforeEach(() => {
  boardReady.value = true;
});
afterEach(() => {
  cleanup();
  boardReady.value = false;
});

const running: LaneState = {
  ...EMPTY_BOARD.lane,
  paused: false,
  task: LanePhase.working,
  triage: LanePhase.idle,
  validate: LanePhase.idle,
};
const retry: BoardAgent = { name: 'w', role: 'task', alive: true, briefed: 'starting', taskId: 'hrrh' };

function head(lane: LaneState, agents: BoardAgent[] = []): string {
  const { container } = render(RightNowPanel, {
    props: { lane, agents, tasks: [], counts: EMPTY_BOARD.counts },
  });
  return container.textContent ?? '';
}

describe('the panel while the network is down', () => {
  it('says Offline, even over a live retry worker', () => {
    const text = head({ ...running, offline: Date.now() - 30_000 }, [retry]);
    expect(text).toContain('Offline — waiting for the network, lanes resume by themselves');
    expect(text).not.toMatch(/error/i);
  });

  it('drops the Offline line the moment the network is back', () => {
    const text = head(running, [retry]);
    expect(text).not.toContain('Offline');
  });

  it('a paused board stays Paused: nothing would retry anyway', () => {
    const text = head({ ...EMPTY_BOARD.lane, offline: Date.now() });
    expect(text).not.toContain('Offline');
    expect(text).toContain('Paused');
  });
});
