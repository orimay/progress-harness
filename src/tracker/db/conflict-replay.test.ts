import { describe, expect, it } from 'vitest';
import { replaySafe, retryConflictingQueries } from './conflict.ts';

const CONFLICT = new Error('There was a problem with the key-value store: Transaction conflict: Transaction write conflict. This transaction can be retried');

describe('a page write that loses a conflict is re-sent only when re-sending cannot double-apply', () => {
  it('single statements and BEGIN…COMMIT blocks are replay-safe; bare multi-statement queries are not', () => {
    expect(replaySafe('UPDATE task SET x = 1 WHERE id = $id;')).toBe(true);
    expect(replaySafe('BEGIN TRANSACTION;\nCREATE a;\nCREATE b;\nCOMMIT TRANSACTION;')).toBe(true);
    expect(replaySafe('BEGIN; CREATE a; CREATE b; COMMIT')).toBe(true);
    expect(replaySafe('CREATE a; CREATE b;')).toBe(false);
    expect(replaySafe('BEGIN; CREATE a; COMMIT; BEGIN; CREATE b; COMMIT')).toBe(false);
    expect(replaySafe("CREATE note SET body = 'a; b'")).toBe(false);
  });

  it('a replay-safe query that conflicts is re-sent until it lands; an unsafe one surfaces the conflict', async () => {
    let sent = 0;
    const fake = {
      query: (sql: string) => {
        const run = async (): Promise<unknown[]> => {
          sent++;
          if (sent < 3) throw CONFLICT;
          return [sql];
        };
        return {
          then: (ok: (v: unknown) => unknown, ko: (e: unknown) => unknown) => run().then(ok, ko),
          retry: (o: { retryable: (e: unknown) => boolean; attempts: number }) => (async () => {
            for (let i = 0; ; i++) {
              try { return await run(); } catch (e) { if (i >= o.attempts || !o.retryable(e)) throw e; }
            }
          })(),
        };
      },
    };
    retryConflictingQueries(fake as never);
    await expect(fake.query('UPDATE task SET x = 1')).resolves.toEqual(['UPDATE task SET x = 1']);
    sent = 0;
    await expect(fake.query('CREATE a; CREATE b')).rejects.toThrow('can be retried');
  });
});
