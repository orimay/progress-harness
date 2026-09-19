import { describe, expect, it } from 'vitest';
import { boardReadDelta, frameDelta, type BoardReadFacts } from './board-diagnostics.ts';

const full: BoardReadFacts = {
  root: '/p',
  hasTracker: true,
  connected: true,
  connection: 'daemon:27184/agent for /p',
  error: null,
  tasks: 32,
  questions: 1,
  remaining: 32,
  done: 2341,
};
const empty: BoardReadFacts = { ...full, tasks: 0, questions: 0, remaining: 0, done: 0 };

describe('boardReadDelta', () => {
  it('records the first read', () => {
    expect(boardReadDelta(null, full)).toContain('(first read)');
  });

  it('says nothing when the read is the same kind as the last one', () => {
    expect(boardReadDelta(full, { ...full, tasks: 31, remaining: 31 })).toBeNull();
  });

  it('records a board that went empty, with what it held before', () => {
    const line = boardReadDelta(full, empty);
    expect(line).toContain('WENT EMPTY');
    expect(line).toContain('was tasks=32');
    expect(line).toContain('root=/p');
  });

  it('records the board coming back', () => {
    expect(boardReadDelta(empty, full)).toContain('came back');
  });

  it('records a lost connection and a new error', () => {
    expect(boardReadDelta(full, { ...full, connected: false })).toContain('connected=no');
    expect(boardReadDelta(full, { ...full, error: 'no tracker' })).toContain('error=no tracker');
  });

  it('records the root changing, which is the other way a board empties', () => {
    expect(boardReadDelta(full, { ...full, root: '/other' })).toContain('root=/other');
  });
});

describe('which store answered', () => {
  it('records a board whose connection moved, even when the numbers did not', () => {
    const line = boardReadDelta(full, { ...full, connection: 'mem (in-process)' });
    expect(line).toContain('store=mem (in-process)');
  });

  it('carries the store on every line it prints', () => {
    expect(boardReadDelta(null, full)).toContain('store=daemon:27184/agent');
  });
});

describe('frameDelta', () => {
  const snapshot = (n: number, version: number) => ({
    type: 'snapshot',
    version,
    payload: { tasks: Array.from({ length: n }, (_, i) => i) },
  });
  const patch = (order: null | string[], version: number) => ({
    type: 'patch',
    version,
    delta: order ? { tasks: { order, upsert: [] } } : { fields: { connected: true } },
  });

  it('records every whole board, because that is what a reader starts from', () => {
    expect(frameDelta('panel', null, snapshot(32, 1)).line).toBe(
      'FRAME panel whole board v=1 tasks=32',
    );
    expect(frameDelta('panel', 32, snapshot(32, 5)).line).toContain('whole board v=5 tasks=32');
  });

  it('says nothing about a patch that leaves the task list alone', () => {
    expect(frameDelta('panel', 32, patch(null, 2))).toEqual({ line: null, tasks: 32 });
  });

  it('says nothing when the list is the same length as the reader already has', () => {
    expect(frameDelta('panel', 2, patch(['a', 'b'], 3))).toEqual({ line: null, tasks: 2 });
  });

  it('records a frame that empties a reader that held work — the reported failure', () => {
    const { line, tasks } = frameDelta('view', 32, patch([], 7));
    expect(line).toBe('FRAME view patch v=7 tasks=0 (was 32)');
    expect(tasks).toBe(0);
  });
});
