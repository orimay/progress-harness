// @vitest-environment happy-dom
import { cleanup, fireEvent, render, screen } from '@testing-library/vue';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { BoardAgent, BoardTask } from '../shared/protocol.ts';
import FlowStopPanel from './components/FlowStopPanel.vue';
import { FLOW_STOPS, type FlowNodeData, taskFacts } from './flow-graph.ts';
import { activeTab, focusedTaskId } from './nav.ts';
import { STATUS_BORDER } from './status-palette.ts';

/**
 * WHAT A STOP'S PANEL SAYS — the list the Flow tab floats beside a hovered stop and pins beside
 * the graph on a click. Reached by role and text; the panel has no test hooks.
 */
const stop = (key: string) => {
  const found = FLOW_STOPS.find(s => s.key === key);
  if (!found) throw new Error(key);
  return found;
};

const task = (t: Partial<BoardTask> & { id: string }): BoardTask => ({ ask: t.id, state: 'open', ...t });

const data = (key: string, tasks: BoardTask[]): FlowNodeData => ({
  stop: stop(key),
  count: tasks.length,
  workers: 0,
  live: false,
  quiet: tasks.length === 0,
  tasks,
});

const worker = { name: 'w-1', role: 'task', alive: true, taskId: 'task:a' } as BoardAgent;

afterEach(cleanup);

describe('the task details a stop carries', () => {
  it('says how far along each task is and what it waits on', () => {
    const facts = taskFacts(
      task({
        id: 'task:a',
        acsTotal: 4,
        acChecks: [{ ac: 1, checked: 'x', result: 'y' }],
        questions: [{ id: 'q1', ask: 'which?' }, { id: 'q2', ask: 'done', answer: 'yes' }],
        blockedBy: [{ id: 'task:b', summary: 'build the bridge' }],
        children: 2,
        subtasksTotal: 3,
      }),
      [worker],
    );
    expect(facts).toEqual([
      'w-1 is working on it',
      '1 of 4 criteria verified',
      '1 question waiting on you',
      'Waiting on: build the bridge',
      '1 of 3 subtasks done',
    ]);
  });

  it('counts a single subtask in the singular, done or not', () => {
    expect(taskFacts(task({ id: 'task:s', children: 1, subtasksTotal: 1 }), [])).toEqual(['0 of 1 subtask done']);
    expect(taskFacts(task({ id: 'task:t', subtasksTotal: 1 }), [])).toEqual(['1 of 1 subtask done']);
  });

  it('says nothing about a task that has nothing beyond its title', () => {
    expect(taskFacts(task({ id: 'task:z' }), [worker])).toEqual([]);
  });
});

describe('the stop panel', () => {
  it('lists every task with its ask, its details and its done-when', () => {
    render(FlowStopPanel, {
      props: {
        data: data('active', [
          task({ id: 'task:a', summary: 'Hover card', ask: 'Show details on hover', verify: 'hover shows it', acsTotal: 2 }),
        ]),
        agents: [worker],
        floating: true,
      },
    });
    expect(screen.getByRole('button', { name: 'Hover card' })).toBeTruthy();
    expect(screen.getByText('Show details on hover')).toBeTruthy();
    expect(screen.getByText('w-1 is working on it')).toBeTruthy();
    expect(screen.getByText('0 of 2 criteria verified')).toBeTruthy();
    expect(screen.getByText('hover shows it')).toBeTruthy();
  });

  it('opens a task on the Tasks tab when its title is clicked', async () => {
    render(FlowStopPanel, {
      props: { data: data('open', [task({ id: 'task:a', summary: 'Hover card' })]), agents: [] },
    });
    await fireEvent.click(screen.getByRole('button', { name: 'Hover card' }));
    expect(activeTab.value).toBe('tasks');
    expect(focusedTaskId.value).toBe('task:a');
  });

  it('floats edged in its stop hue, from the shared panel token', () => {
    render(FlowStopPanel, {
      props: { data: data('blocked', []), agents: [], floating: true },
    });
    const panel = screen.getByRole('complementary');
    for (const cls of STATUS_BORDER.blocked.split(' ')) expect(panel.className).toContain(cls);
    expect(panel.className).toContain('rounded-xl');
    expect(panel.className).not.toContain('border-zinc-800/70');
  });

  // No layout in happy-dom, so the placement is read from the stylesheet the webview ships; what
  // those rules do in a real browser was measured in Chrome (task nfwm4s2h9d4twn9cqqp1's log).
  it('floats anchored to the stop, right of it, else below, else above, scrolling past its cap', () => {
    render(FlowStopPanel, {
      props: { data: data('active', []), agents: [], floating: true },
    });
    expect(screen.getByRole('complementary').classList).toContain('flow-hover-card');

    const css = readFileSync(resolve(import.meta.dirname, 'style.css'), 'utf8');
    const rule = (selector: string) => {
      const m = css.match(new RegExp(`${selector.replace(/[.-]/g, '\\$&')}\\s*\\{([^}]*)\\}`));
      if (!m?.[1]) throw new Error(`no rule for ${selector}`);
      return m[1].replace(/\s+/g, ' ');
    };
    expect(rule('.flow-hover-anchor')).toContain('anchor-name: --flow-hover-stop;');
    const card = rule('.flow-hover-card');
    expect(card).toContain('position-anchor: --flow-hover-stop;');
    expect(card).toContain('position-area: right span-bottom;');
    expect(card).toContain('position-try-fallbacks: flip-block, --flow-hover-below, --flow-hover-above;');
    expect(card).toContain('max-height: min(420px, calc(100vh - 16px));');
    expect(card).toContain('overflow-y: auto;');
    expect(rule('@position-try --flow-hover-below')).toContain('position-area: bottom span-all;');
    expect(rule('@position-try --flow-hover-above')).toContain('position-area: top span-all;');
    for (const at of ['below', 'above']) {
      expect(rule(`@position-try --flow-hover-${at}`)).toContain('max-height: min(420px, calc(100% - 16px));');
    }
  });

  it('hands the parked stop to the Questions tab', async () => {
    render(FlowStopPanel, { props: { data: data('parked', []), agents: [] } });
    await fireEvent.click(screen.getByRole('button', { name: 'Answer the questions →' }));
    expect(activeTab.value).toBe('questions');
  });
});
