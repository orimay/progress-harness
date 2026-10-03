// @vitest-environment happy-dom
import { cleanup, render } from '@testing-library/vue';
import { afterEach, describe, expect, it } from 'vitest';
import type { BoardAgent, BoardTask } from '../shared/protocol.ts';
import { EMPTY_BOARD } from '../shared/empty-board.ts';
import RightNowPanel from './components/RightNowPanel.vue';

/**
 * THE TRIAGE LANE NAMES ITS MESSAGE. User report, 2026-09-25: "on the triage lane status is not
 * clear — what message it is working on, what it does". The row printed the page the worker was
 * on ("on the triage page") and nothing about the message.
 */

afterEach(cleanup);

function triageRow(agent: Partial<BoardAgent>, tasks: BoardTask[] = []) {
  const { container } = render(RightNowPanel, {
    props: {
      lane: EMPTY_BOARD.lane,
      agents: [
        { name: 'worker-triage', role: 'triage', alive: true, briefed: 'filing a task', ...agent },
      ],
      tasks,
      counts: EMPTY_BOARD.counts,
    },
  });
  const name = [...container.querySelectorAll('span')].find(s => s.textContent === 'worker-triage')!;
  return name.parentElement!;
}

describe('a triage worker row', () => {
  it('quotes the first line of the message it is on, with the whole message on hover', () => {
    const row = triageRow({
      message: { id: 'message:ub8', text: '\n  On the triage page status is not clear\nsecond line' },
    });
    expect(row.textContent).toContain('filing a task');
    expect(row.textContent).toContain('“On the triage page status is not clear”');
    expect(row.textContent).not.toContain('second line');
    const chip = [...row.querySelectorAll('span')].find(s => s.textContent?.startsWith('“'))!;
    expect(chip.title).toContain('ub8');
    expect(chip.title).toContain('second line');
  });

  it('names the message by id when only the id is known', () => {
    expect(triageRow({ message: { id: 'message:ub8' } }).textContent).toContain('message ub8');
  });

  it('lists each task filed from the message, with its status', () => {
    const filed: BoardTask = {
      id: 'yj47',
      ask: 'Show the message on the triage lane',
      summary: 'Triage lane names its message',
      state: 'open',
      stateRaw: 'open',
      messages: [{ id: 'ub8', text: 'status is not clear', triaged: true }],
    };
    const other: BoardTask = { ...filed, id: 'zz', summary: 'Unrelated', messages: [{ id: 'xx', text: '', triaged: true }] };
    const row = triageRow({ message: { id: 'message:ub8', text: 'status is not clear' } }, [filed, other]);
    const buttons = [...row.querySelectorAll('button')].map(b => b.textContent?.trim());
    expect(buttons).toEqual(['filed: Triage lane names its message · open']);
  });
});

/**
 * AN IDLE LANE SHOWS NO MESSAGE. User report, 2026-10-03: "lane shows task, even though it's not
 * working on anything" — a finished triage worker kept quoting the message it had filed.
 */
describe('a triage worker that has finished', () => {
  it('quotes no message and lists no filed task', () => {
    const filed: BoardTask = {
      id: 'yj47',
      ask: 'Findings are child tasks',
      summary: 'Findings are child tasks',
      state: 'open',
      stateRaw: 'open',
      messages: [{ id: 'h2e', text: 'any findings must be child tasks', triaged: true }],
    };
    const row = triageRow(
      { alive: false, briefed: 'worker triage done (12s)', message: { id: 'message:h2e', text: 'any findings must be child tasks' } },
      [filed],
    );
    expect(row.textContent).toContain('worker triage done (12s)');
    expect(row.textContent).not.toContain('any findings');
    expect(row.textContent).not.toContain('message h2e');
    expect(row.querySelectorAll('button')).toHaveLength(0);
  });
});
