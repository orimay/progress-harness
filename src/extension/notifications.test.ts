import { describe, expect, it } from 'vitest';
import type { NotificationSettings } from '../shared/protocol.ts';
import { type NotificationFacts, noticesFor } from './notifications.ts';

const ALL_ON: NotificationSettings = { allTasksDone: true, responses: true, questions: true };
const ALL_OFF: NotificationSettings = { allTasksDone: false, responses: false, questions: false };

const facts = (over: Partial<NotificationFacts> = {}): NotificationFacts => ({
  root: '/r',
  workable: 2,
  questionIds: [],
  noteIds: [],
  ...over,
});

const kinds = (
  prev: NotificationFacts | undefined,
  next: NotificationFacts,
  s: NotificationSettings,
): string[] => noticesFor(prev, next, s).map(n => n.kind);

describe('all tasks done', () => {
  const before = facts({ workable: 1 });
  const after = facts({ workable: 0 });

  it('fires when the last workable task leaves, only with its switch on', () => {
    expect(kinds(before, after, ALL_ON)).toEqual(['allTasksDone']);
    expect(kinds(before, after, { ...ALL_ON, allTasksDone: false })).toEqual([]);
  });

  it('does not fire again while nothing is workable', () => {
    expect(kinds(after, after, ALL_ON)).toEqual([]);
  });

  it('does not read a failed tracker read as done, either way', () => {
    expect(kinds(facts({ workable: null }), after, ALL_ON)).toEqual([]);
    expect(kinds(before, facts({ workable: null }), ALL_ON)).toEqual([]);
  });
});

describe('responses', () => {
  it('fires on a note id not seen before, only with its switch on', () => {
    const next = facts({ noteIds: ['n1', 'n2'] });
    expect(kinds(facts({ noteIds: ['n1'] }), next, ALL_ON)).toEqual(['responses']);
    expect(kinds(facts({ noteIds: ['n1'] }), next, { ...ALL_ON, responses: false })).toEqual([]);
  });

  it('stays quiet when a note is acknowledged', () => {
    expect(kinds(facts({ noteIds: ['n1'] }), facts(), ALL_ON)).toEqual([]);
  });
});

describe('questions', () => {
  it('fires on a question id not seen before, only with its switch on', () => {
    const next = facts({ questionIds: ['q1'] });
    expect(kinds(facts(), next, ALL_ON)).toEqual(['questions']);
    expect(kinds(facts(), next, { ...ALL_ON, questions: false })).toEqual([]);
  });

  it('counts the new ones in its text', () => {
    const [notice] = noticesFor(facts(), facts({ questionIds: ['q1', 'q2'] }), ALL_ON);
    expect(notice?.text).toContain('2 new questions');
  });
});

describe('baseline', () => {
  const busy = facts({ workable: 0, questionIds: ['q1'], noteIds: ['n1'] });

  it('the first snapshot only sets it — opening the board replays nothing', () => {
    expect(kinds(undefined, busy, ALL_ON)).toEqual([]);
  });

  it('a root switch starts it again', () => {
    expect(kinds(facts({ root: '/other' }), busy, ALL_ON)).toEqual([]);
  });

  it('all switches off raises nothing, whatever changed', () => {
    expect(kinds(facts({ workable: 1 }), busy, ALL_OFF)).toEqual([]);
  });
});
