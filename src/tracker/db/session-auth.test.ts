// oxlint-disable typescript/require-await -- see below
// A test double that stands in for an async port is `async` because the PORT is — `spawn`,
// `judge`, `taskState`, `query` all return promises — not because it has anything to await. The
// rule reads the body and cannot see the contract; a forgotten await is still caught by
// `no-floating-promises`, which stays on.
import type { Surreal } from 'surrealdb';
import { describe, expect, it, vi } from 'vitest';
import { keepRootAuth, sessionIsRoot } from './daemon.ts';

/** A client that only remembers whether it was asked to sign in again. */
function client(status: string): { signins: number; db: Pick<Surreal, 'signin' | 'status'> } {
  const state = { signins: 0, status };
  const db = {
    get status() {
      return state.status as Surreal['status'];
    },
    signin: async () => {
      state.signins += 1;
      return 'token';
    },
  } as unknown as Pick<Surreal, 'signin' | 'status'>;
  return {
    get signins() {
      return state.signins;
    },
    db,
  };
}

describe('keepRootAuth', () => {
  it('renews the root session before the hour that would silently empty every read', () => {
    vi.useFakeTimers();
    const c = client('connected');
    const stop = keepRootAuth(c.db, 1000);
    vi.advanceTimersByTime(3000);
    expect(c.signins).toBe(3);
    stop();
    vi.advanceTimersByTime(3000);
    expect(c.signins).toBe(3);
    vi.useRealTimers();
  });

  it('stops itself once the client is gone — the reconnect signs in on its own', () => {
    vi.useFakeTimers();
    const c = client('disconnected');
    keepRootAuth(c.db, 1000);
    vi.advanceTimersByTime(5000);
    expect(c.signins).toBe(0);
    vi.useRealTimers();
  });
});

/**
 * THE OTHER HALF: what to ask when the renewal did not happen. A 20-minute timer is exactly what a
 * sleeping laptop suspends, so the board still has to be able to tell "no work" from "no longer
 * allowed to see the work" — and from the rows alone it cannot (both are empty sets, status OK).
 */
describe('sessionIsRoot', () => {
  it('is true when INFO FOR DB answers — a root session, so an empty board really is empty', async () => {
    const asked: string[] = [];
    const db = {
      query: async (sql: string) => {
        asked.push(sql);
        return [{ tables: {} }];
      },
    };
    expect(await sessionIsRoot(db as never)).toBe(true);
    expect(asked).toEqual(['INFO FOR DB']);
  });

  it('is false when INFO FOR DB is refused — the lapsed session that reads as an empty tracker', async () => {
    const db = {
      query: async () => {
        // Verbatim shape of the live daemon's answer to an unauthenticated caller, measured on
        // 127.0.0.1:27184: the SELECTs beside it answer `result: [] status: OK` with no error.
        throw new Error('IAM error: Not enough permissions to perform this action');
      },
    };
    expect(await sessionIsRoot(db as never)).toBe(false);
  });
});
