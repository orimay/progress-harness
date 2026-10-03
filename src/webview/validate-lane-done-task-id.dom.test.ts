// @vitest-environment happy-dom
import { cleanup, render } from '@testing-library/vue';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { EMPTY_BOARD } from '../shared/empty-board.ts';
import { applyWorkerUpdate, liveAgents, resetAgents } from '../extension/agents.ts';
import RightNowPanel from './components/RightNowPanel.vue';

/**
 * THE VALIDATE LANE KEEPS ITS TASK ID ONCE THE RUN IS OVER. User request, 2026-10-01: "validate
 * lane shows task id when work is done". The row is driven through the updates `runWorker` sends
 * for one validate run — `starting` with the task, `working`, then `returned` or `failed` — and
 * painted from the registry the snapshot reads.
 */

beforeEach(resetAgents);
afterEach(cleanup);

function validateRow() {
  const { container } = render(RightNowPanel, {
    props: { lane: EMPTY_BOARD.lane, agents: liveAgents(), tasks: [], counts: EMPTY_BOARD.counts },
  });
  return [...container.querySelectorAll('span')].find(s => s.textContent === 'worker-validate')!
    .parentElement!;
}

function run(end: 'failed' | 'returned') {
  const base = { agent: 'worker-validate', lane: 'validate' as const };
  applyWorkerUpdate({ ...base, taskId: 'task:vq7', state: 'starting', message: 'spawning' });
  applyWorkerUpdate({ ...base, state: 'working', message: 'validating' });
  applyWorkerUpdate({ ...base, taskId: 'task:vq7', state: end, message: 'worker validate done' });
}

describe('a validate worker that has finished', () => {
  it.each(['returned', 'failed'] as const)('still names its task on the lane row (%s)', end => {
    run(end);

    expect(liveAgents()).toMatchObject([{ role: 'validate', alive: false, taskId: 'vq7' }]);
    expect(validateRow().lastElementChild!.textContent!.trim()).toBe('vq7');
  });
});

describe('a finished validate run whose task the task lane is working again', () => {
  it('says it sent the task back, so the two rows on one id are explained', () => {
    run('returned');
    applyWorkerUpdate({ agent: 'worker-task', lane: 'task', taskId: 'task:vq7', state: 'starting', message: 'spawning' });

    expect(validateRow().textContent).toContain('sent back — task lane reworking it');
  });

  it('says nothing of the kind while the task lane is on another task', () => {
    run('returned');
    applyWorkerUpdate({ agent: 'worker-task', lane: 'task', taskId: 'task:other', state: 'starting', message: 'spawning' });

    expect(validateRow().textContent).not.toContain('sent back');
  });
});
