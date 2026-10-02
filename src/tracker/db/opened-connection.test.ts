import { describe, expect, it } from 'vitest';
import { noteOpenedConnection, openedConnection } from './daemon.ts';

/**
 * Each folder's `BOARD` line names that folder's store. With two folders open, one process-wide
 * slot made a line about the first folder name the second folder's port and namespace
 * (`.guide/harness.log`, 2026-09-30), and sent a worker after the wrong cause.
 */
describe('openedConnection', () => {
  it("answers the asked root's store after another root opened later", () => {
    noteOpenedConnection('/work/first', 27184, 'first_ns');
    noteOpenedConnection('/work/second', 27185, 'second_ns');

    expect(openedConnection('/work/first')).toEqual({
      root: '/work/first',
      port: 27184,
      namespace: 'first_ns',
    });
    expect(openedConnection('/work/second')?.port).toBe(27185);
  });

  it('answers null for a root that never opened', () => {
    expect(openedConnection('/work/never')).toBeNull();
  });
});
