import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  opencodeKey,
  probeOpencodeReset,
  providerOf,
  retryAfterMs,
  ZEN_BASE,
} from './opencode-reset.ts';

/**
 * MEASURED 2026-09-24 against the live gateway, which is where every expectation below comes from:
 *
 *     HTTP/2 429
 *     retry-after: 6936
 *     {"type":"error","error":{"type":"FreeUsageLimitError","message":"Rate limit exceeded ..."}}
 *
 * The same cap, through `opencode run --print-logs`, is one line with no number in it at all. So
 * the point of this module is the header, and the point of these tests is that a missing, odd or
 * unreachable header costs the caller nothing.
 */

const res = (headers: Record<string, string>): Response =>
  ({ headers: new Headers(headers) }) as Response;

describe('which gateway to ask', () => {
  it('splits the provider off the model id', () => {
    expect(providerOf('opencode/big-pickle')).toBe('opencode');
    expect(providerOf('opencode-go/glm-5.3')).toBe('opencode-go');
    expect(providerOf('claude-opus-5')).toBeUndefined();
  });

  it('knows the two Zen bases and nothing else', () => {
    expect(ZEN_BASE.opencode).toBe('https://opencode.ai/zen/v1');
    expect(ZEN_BASE['opencode-go']).toBe('https://opencode.ai/zen/go/v1');
  });
});

describe('reading retry-after', () => {
  it('takes a plain count of seconds', () => {
    expect(retryAfterMs('6936')).toBe(6_936_000);
    expect(retryAfterMs(' 60 ')).toBe(60_000);
  });

  /** The header's other legal form is an HTTP date. Read as a number it would be NaN or a stray
   *  integer, and a reset in the past reads as "already lifted" — straight back into the wall. */
  it('refuses anything that is not seconds', () => {
    expect(retryAfterMs('Wed, 24 Sep 2026 22:04:24 GMT')).toBeUndefined();
    expect(retryAfterMs('')).toBeUndefined();
    expect(retryAfterMs(null)).toBeUndefined();
    expect(retryAfterMs('12.5')).toBeUndefined();
  });
});

describe('probing', () => {
  const now = 1_700_000_000_000;
  const key = { OPENCODE_API_KEY: 'k' };
  const withKey = async (fn: () => Promise<unknown>) => {
    const had = process.env.OPENCODE_API_KEY;
    process.env.OPENCODE_API_KEY = key.OPENCODE_API_KEY;
    try {
      return await fn();
    } finally {
      if (had === undefined) delete process.env.OPENCODE_API_KEY;
      else process.env.OPENCODE_API_KEY = had;
    }
  };

  it('dates the reset from the header, and asks the model without its provider prefix', async () => {
    let sent: { url: string; body: unknown } | undefined;
    const answer = await withKey(() =>
      probeOpencodeReset({
        model: 'opencode/big-pickle',
        now,
        fetchImpl: (async (url: string, init: RequestInit) => {
          sent = { url: String(url), body: JSON.parse(String(init.body)) };
          return res({ 'retry-after': '6936' });
        }) as unknown as typeof fetch,
      }),
    );
    expect(answer).toBe(now + 6_936_000);
    expect(sent?.url).toBe('https://opencode.ai/zen/v1/chat/completions');
    expect((sent?.body as { model: string }).model).toBe('big-pickle');
  });

  it('says nothing when the answer carries no header', async () => {
    const answer = await withKey(() =>
      probeOpencodeReset({
        model: 'opencode/big-pickle',
        now,
        fetchImpl: (async () => res({})) as unknown as typeof fetch,
      }),
    );
    expect(answer).toBeUndefined();
  });

  /** Every failure is silent: the cap is already held on the CLI's own word, and a probe that
   *  throws must not unsettle it. */
  it('says nothing when the gateway cannot be reached at all', async () => {
    const answer = await withKey(() =>
      probeOpencodeReset({
        model: 'opencode/big-pickle',
        now,
        fetchImpl: (async () => {
          throw new Error('offline');
        }) as unknown as typeof fetch,
      }),
    );
    expect(answer).toBeUndefined();
  });

  it('does not ask about a provider it has no gateway for', async () => {
    let called = false;
    const answer = await withKey(() =>
      probeOpencodeReset({
        model: 'claude-opus-5',
        now,
        fetchImpl: (async () => {
          called = true;
          return res({ 'retry-after': '60' });
        }) as unknown as typeof fetch,
      }),
    );
    expect(answer).toBeUndefined();
    expect(called).toBe(false);
  });

  it('does not ask at all when no key is signed in', async () => {
    let called = false;
    const had = process.env.OPENCODE_API_KEY;
    delete process.env.OPENCODE_API_KEY;
    try {
      const answer = await probeOpencodeReset({
        model: 'opencode/big-pickle',
        now,
        home: '/nowhere-at-all',
        fetchImpl: (async () => {
          called = true;
          return res({ 'retry-after': '60' });
        }) as unknown as typeof fetch,
      });
      expect(answer).toBeUndefined();
      expect(called).toBe(false);
    } finally {
      if (had !== undefined) process.env.OPENCODE_API_KEY = had;
    }
  });

  it('reads the key opencode itself signed in with, never a second copy of it', () => {
    const had = process.env.OPENCODE_API_KEY;
    delete process.env.OPENCODE_API_KEY;
    try {
      // The path is the CLI's own auth store; a missing one is simply no key.
      expect(opencodeKey('opencode', '/nowhere-at-all')).toBeUndefined();
    } finally {
      if (had !== undefined) process.env.OPENCODE_API_KEY = had;
    }
  });
});

/**
 * THE WIRING, walked on the source: the host module cannot be imported without `vscode` (same
 * approach as `supervisor-wiring.test.ts`). What matters is WHEN the probe runs — after the hold,
 * never as a condition of taking one — and that a claude cap, which states its own reset, is never
 * overwritten by a header.
 */
describe('where the probe is called from', () => {
  const host = readFileSync(join(__dirname, 'index.ts'), 'utf8');

  it('refines a hold that is already taken', () => {
    expect(host).toContain('void timeCap(opts.assignment, opts.limit);');
    expect(host.indexOf('const hold = noteSessionLimit({ profile')).toBeLessThan(
      host.indexOf('void timeCap('),
    );
  });

  it('asks only a backend that has a reset probe, and only when the CLI named no reset', () => {
    expect(host).toContain('backendFor(assignment.profile).capReset?.(assignment.model)');
    expect(host).toContain('if (limit.resetsAt !== undefined) return;');
  });

  it('never resurrects a hold that has since gone', () => {
    expect(host).toContain('if (!limitHold(profile, assignment.model)) return;');
  });
});
