import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import type { BoardCounts } from '../shared/protocol.ts';
import { laneQueue } from './useBoard.ts';

const counts = (over: Partial<BoardCounts> = {}): BoardCounts => ({
  open: 4,
  active: 1,
  validating: 0,
  blocked: 0,
  remaining: 5,
  parked: 0,
  questions: 0,
  doneSession: 0,
  triaging: 0,
  unprocessed: 2,
  ...over,
});

describe('each lane counts its own queue', () => {
  it('triage counts messages not filed yet', () => {
    expect(laneQueue('triage', counts(), 0)).toMatchObject({ count: 2, text: '2 waiting' });
  });

  it('triage does not count a message a live triage worker holds but has not checked out', () => {
    expect(laneQueue('triage', counts(), 0, 1)).toMatchObject({ count: 1, text: '1 waiting' });
    expect(laneQueue('triage', counts({ unprocessed: 1 }), 0, 1)).toMatchObject({ count: 0 });
    expect(laneQueue('triage', counts({ triaging: 1 }), 0, 1)).toMatchObject({ count: 2 });
  });

  it('task counts tasks ready to work', () => {
    expect(laneQueue('task', counts(), 0)).toMatchObject({ count: 4, text: '4 waiting' });
  });

  it('validate counts tasks handed over and not checked', () => {
    expect(laneQueue('validate', counts(), 3)).toMatchObject({ count: 3, text: '3 waiting' });
    expect(laneQueue('validate', counts(), undefined)).toMatchObject({ count: 0, text: '0 waiting' });
  });

  it('says "not read" instead of 0 when the tracker was not read', () => {
    expect(laneQueue('task', counts({ open: null }), 0)).toMatchObject({
      count: null,
      text: 'queue not read',
    });
  });
});

describe('RightNowPanel paints the queue on the lane head line', () => {
  const panel = readFileSync(resolve(import.meta.dirname, 'components/RightNowPanel.vue'), 'utf8');

  it('computes it per lane and prints it inside the head', () => {
    expect(panel).toContain('queue: laneQueue(role, props.counts, props.lane.validatePending, painted.value.byRole.triage.filter(a => a.alive).length)');
    const head = panel.slice(panel.indexOf('<div :class="ui.laneHead()">'), panel.indexOf('<div :class="ui.does()">'));
    expect(head).toContain('{{ l.queue.text }}');
  });
});
