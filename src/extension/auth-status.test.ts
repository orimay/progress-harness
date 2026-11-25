import { chmodSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { AuthStatus } from './auth-status.ts';
import {
  AUTH_CACHE_MS,
  AuthStatusCache,
  authStatusCommand,
  probeAuthStatus,
  readAuthStatus,
} from './auth-status.ts';

/**
 * The probe that answers "is this account signed in?" — the question the panel used to answer from
 * a file that survives a logout. See the module header for what that cost on 2026-09-21.
 */

/** A stub `execFile`: answers one directory at a time, the way the real CLI does. */
function execFileStub(
  answers: Record<string, { stdout: string; err?: Error; stderr?: string }>,
  seen?: { dir: string; args: string[] }[],
): never {
  return ((
    _cmd: string,
    args: string[],
    opts: { env: Record<string, string> },
    cb: (err: Error | null, stdout: string, stderr: string) => void,
  ) => {
    const dir = opts.env.CLAUDE_CONFIG_DIR ?? '';
    seen?.push({ dir, args });
    const answer = answers[dir] ?? { stdout: '' };
    setTimeout(() => {
      cb(answer.err ?? null, answer.stdout, answer.stderr ?? '');
    }, 0);
    return undefined;
  }) as never;
}

const SIGNED_IN = JSON.stringify({
  loggedIn: true,
  authMethod: 'claude.ai',
  email: 'alex@example-work.com',
  orgName: 'Provable Markets',
  subscriptionType: 'team',
});
const SIGNED_OUT = JSON.stringify({ loggedIn: false, authMethod: 'none' });

describe('the auth status command', () => {
  it('asks the CLI about ONE config directory, and about the default account by asking about none', () => {
    const added = authStatusCommand('claude', '/Users/x/.claude-accounts/work');
    expect(added.args).toEqual(['auth', 'status', '--json']);
    expect(added.env.CLAUDE_CONFIG_DIR).toBe('/Users/x/.claude-accounts/work');
    // The CLI's own sign-in is the one account that has no directory of its own, and setting the
    // variable to '' would point it at the process's cwd rather than at its default config.
    expect(authStatusCommand('claude', '').env).toEqual({});
  });
});

describe('reading what the CLI answered', () => {
  it('reads a signed-in account, with the identity it reports', () => {
    expect(readAuthStatus(SIGNED_IN)).toEqual({
      state: 'in',
      email: 'alex@example-work.com',
      org: 'Provable Markets',
    });
  });

  it('reads a signed-OUT account — the case the old file check could not see', () => {
    expect(readAuthStatus(SIGNED_OUT)).toEqual({ state: 'out' });
  });

  it('finds the object even when the CLI prints something before it', () => {
    expect(readAuthStatus(`warning: update available\n${SIGNED_IN}\n`).state).toBe('in');
  });

  it('never guesses: anything it cannot read is "unknown", not "logged out"', () => {
    // An account wrongly painted as signed out sends the user through a browser sign-in they did
    // not need, on an account that was working.
    for (const answer of ['', 'Please run /login', '{"loggedIn":"yes"}', '{not json']) {
      const status = readAuthStatus(answer);
      expect(status.state).toBe('unknown');
      expect(status.why).toBeTruthy();
    }
  });
});

describe('probing an account', () => {
  it('reads the body even when the CLI exits non-zero — the status is the answer, not the code', async () => {
    const status = await probeAuthStatus('claude', '/dirs/work', {
      execFileFn: execFileStub({ '/dirs/work': { stdout: SIGNED_OUT, err: new Error('exit 1') } }),
    });
    expect(status.state).toBe('out');
  });

  it('is "unknown" with a reason when the CLI cannot be run at all', async () => {
    const status = await probeAuthStatus('claude', '/dirs/work', {
      execFileFn: execFileStub({
        '/dirs/work': { stdout: '', err: new Error('spawn claude ENOENT'), stderr: 'not found' },
      }),
    });
    expect(status.state).toBe('unknown');
    expect(status.why).toContain('ENOENT');
  });
});

describe('the cache the panel reads through', () => {
  /** A probe that counts how often it was really asked, per directory. */
  const counting = (
    answers: Record<string, AuthStatus>,
  ): { asked: string[]; probe: (exe: string, dir: string) => Promise<AuthStatus> } => {
    const asked: string[] = [];
    return {
      asked,
      probe: (_exe, dir) => {
        asked.push(dir);
        return Promise.resolve(answers[dir] ?? { state: 'unknown', why: 'no stub' });
      },
    };
  };

  it('asks once per directory for a whole repaint, however many rows ask at the same time', async () => {
    const { asked, probe } = counting({
      '': { state: 'in', email: 'me@example.com' },
      '/dirs/work': { state: 'out' },
    });
    const cache = new AuthStatusCache({ exe: () => 'claude', probe });
    const [a, b, c] = await Promise.all([cache.get(''), cache.get(''), cache.get('/dirs/work')]);
    expect(a).toEqual(b);
    expect(a.state).toBe('in');
    expect(c.state).toBe('out');
    // Two directories, two children — not one per row, and not one per repaint of a row.
    expect(asked).toEqual(['', '/dirs/work']);
    await cache.get('');
    expect(asked).toEqual(['', '/dirs/work']);
  });

  it('peeks without asking, so painting a board never spawns anything', async () => {
    const { asked, probe } = counting({ '/dirs/work': { state: 'out' } });
    const cache = new AuthStatusCache({ exe: () => 'claude', probe });
    expect(cache.peek('/dirs/work')).toBeUndefined();
    expect(asked).toEqual([]);
    await cache.get('/dirs/work');
    expect(cache.peek('/dirs/work')).toEqual({ state: 'out' });
  });

  it('re-asks once the answer is stale, and the moment something says it changed', async () => {
    let now = 0;
    const { asked, probe } = counting({ '/dirs/work': { state: 'out' } });
    const cache = new AuthStatusCache({ exe: () => 'claude', probe, now: () => now });
    await cache.get('/dirs/work');
    now += AUTH_CACHE_MS - 1;
    await cache.get('/dirs/work');
    expect(asked).toHaveLength(1);
    now += 2;
    await cache.get('/dirs/work');
    expect(asked).toHaveLength(2);
    // A finished sign-in does not wait out the window: it drops what we knew.
    cache.refresh('/dirs/work');
    expect(cache.peek('/dirs/work')).toBeUndefined();
    await cache.get('/dirs/work');
    expect(asked).toHaveLength(3);
  });
});

/**
 * A window launched with its own user-data-dir (a scratch window) can carry a CLAUDE_CONFIG_DIR of
 * its own. Workers drop it and run as the profile's account; the probe must answer for that same
 * account, or the board calls signed-in profiles signed out while their workers run (2026-11-25).
 */
describe('probing under a window launched with a different config dir', () => {
  const fakeCli = () => {
    const dir = mkdtempSync(join(tmpdir(), 'auth-probe-'));
    const exe = join(dir, 'claude');
    // Signed in only where the profile's account lives: the default config, or /acct/work.
    writeFileSync(
      exe,
      '#!/bin/sh\ncase "${CLAUDE_CONFIG_DIR-}" in ""|/acct/work) echo \'{"loggedIn":true}\';; *) echo \'{"loggedIn":false}\';; esac\n',
    );
    chmodSync(exe, 0o755);
    return exe;
  };
  const saved = process.env.CLAUDE_CONFIG_DIR;
  afterEach(() => {
    if (saved === undefined) delete process.env.CLAUDE_CONFIG_DIR;
    else process.env.CLAUDE_CONFIG_DIR = saved;
  });

  it('a default-account profile is signed in even when the host env points elsewhere', async () => {
    process.env.CLAUDE_CONFIG_DIR = '/scratch/user-data-dir/claude';
    expect((await probeAuthStatus(fakeCli(), '')).state).toBe('in');
  });

  it('a profile with its own dir is asked about that dir, not the host one', async () => {
    process.env.CLAUDE_CONFIG_DIR = '/scratch/user-data-dir/claude';
    expect((await probeAuthStatus(fakeCli(), '/acct/work')).state).toBe('in');
    expect((await probeAuthStatus(fakeCli(), '/acct/gone')).state).toBe('out');
  });
});
