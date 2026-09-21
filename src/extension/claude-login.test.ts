import { chmodSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { claudeLoginCommand, signInUrl, startClaudeLogin } from './claude-login.ts';

/**
 * SIGNING A SECOND CLAUDE ACCOUNT IN FROM THE PANEL, asserted on a real spawn.
 *
 * The user asked for one button that takes them to a browser login and comes back with an
 * authenticated profile, instead of being told to open a terminal and type `/login`. What makes
 * that possible is `claude auth login`, measured on 2.1.275: it opens the browser itself, prints
 * `If the browser didn't open, visit: <url>`, takes the code back over a loopback callback and
 * writes the account into the config directory it was pointed at — with stdin closed and stdout a
 * pipe, which is how the extension host runs it.
 *
 * The stub `claude` here stands in for exactly that shape: it records the argv and environment it
 * was handed, prints the same URL line, and writes the same `.claude.json` the real one does. So
 * what these cases pin is what the spawned process received and what the directory held
 * afterwards, never what the source says.
 */

const URL_LINE =
  'https://claude.com/cai/oauth/authorize?code=true&client_id=9d1c250a&response_type=code';

/** A stub `claude` that behaves like `claude auth login`: records argv + CLAUDE_CONFIG_DIR, prints
 *  the sign-in URL, and (unless told not to) writes the account into the config directory. */
function stubClaude(opts: { exitCode?: number; signsIn?: boolean } = {}): {
  argvFile: string;
  configDir: string;
  envFile: string;
  exe: string;
} {
  const dir = mkdtempSync(join(tmpdir(), 'ph-claude-login-'));
  const configDir = mkdtempSync(join(tmpdir(), 'ph-account-'));
  const argvFile = join(dir, 'argv.txt');
  const envFile = join(dir, 'env.txt');
  const exe = join(dir, 'claude');
  const account = JSON.stringify({
    oauthAccount: { emailAddress: 'work@example-team.com', organizationName: 'Example Team' },
  });
  writeFileSync(
    exe,
    [
      '#!/bin/sh',
      `printf '%s\\n' "$@" > ${JSON.stringify(argvFile)}`,
      `printf '%s' "\${CLAUDE_CONFIG_DIR-UNSET}" > ${JSON.stringify(envFile)}`,
      `echo "If the browser didn't open, visit: ${URL_LINE}"`,
      ...(opts.signsIn === false
        ? []
        : [`printf '%s' ${JSON.stringify(account)} > "$CLAUDE_CONFIG_DIR/.claude.json"`]),
      `exit ${opts.exitCode ?? 0}`,
    ].join('\n'),
  );
  chmodSync(exe, 0o755);
  return { argvFile, configDir, envFile, exe };
}

describe('what the sign-in is run as', () => {
  it('runs `claude auth login` against the account directory, with no flag the CLI lacks', () => {
    const { args, cmd, env } = claudeLoginCommand('/bin/claude', '/home/x/.claude-accounts/work');
    expect(cmd).toBe('/bin/claude');
    expect(args).toEqual(['auth', 'login', '--claudeai']);
    // The account is the directory and nothing else — the same rule a worker spawn follows.
    expect(env).toEqual({ CLAUDE_CONFIG_DIR: '/home/x/.claude-accounts/work' });
    expect(args).not.toContain('--profile');
    // The CLI's own account is the one with no directory of its own: re-signing it in must not
    // point the CLI at the cwd.
    expect(claudeLoginCommand('/bin/claude', '').env).toEqual({});
  });

  it('passes an email through only as the login page pre-fill', () => {
    const { args } = claudeLoginCommand('/bin/claude', '/dir', 'work@example-team.com');
    expect(args).toEqual(['auth', 'login', '--claudeai', '--email', 'work@example-team.com']);
  });
});

describe('finding the sign-in page in the CLI output', () => {
  it('reads the plain line the CLI prints when stdout is a pipe', () => {
    expect(
      signInUrl(`Opening browser to sign in…\nIf the browser didn't open, visit: ${URL_LINE}`),
    ).toBe(URL_LINE);
  });

  it('unwraps the OSC-8 hyperlink the CLI prints when stdout is a terminal', () => {
    // Measured shape: the URL appears twice, once inside the escape and once as the link text.
    const wrapped = `visit: \x1b]8;;${URL_LINE}\x07${URL_LINE}\x1b]8;;\x07\r\n`;
    expect(signInUrl(wrapped)).toBe(URL_LINE);
  });

  it('has nothing to offer before the CLI has printed anything', () => {
    expect(signInUrl('Opening browser to sign in…')).toBeNull();
  });
});

describe('running the sign-in for a new account directory', () => {
  it('signs the directory in and reports the account it now carries', async () => {
    const { argvFile, configDir, envFile, exe } = stubClaude();
    const urls: string[] = [];
    const outcome = await startClaudeLogin({
      configDir,
      exe,
      onUrl: u => urls.push(u),
    }).done;

    // What the spawned process actually received.
    expect(readFileSync(argvFile, 'utf8').split('\n').filter(Boolean)).toEqual([
      'auth',
      'login',
      '--claudeai',
    ]);
    expect(readFileSync(envFile, 'utf8')).toBe(configDir);
    // And what came back: the account, plus the URL offered exactly once for a browser that did
    // not open by itself.
    expect(outcome.ok).toBe(true);
    expect(outcome.email).toBe('work@example-team.com');
    expect(outcome.org).toBe('Example Team');
    expect(urls).toEqual([URL_LINE]);
  });

  it('does not call a directory signed in just because the CLI exited 0', async () => {
    // An exit code alone would label a half-written directory with an email it does not have.
    const { configDir, exe } = stubClaude({ signsIn: false });
    const outcome = await startClaudeLogin({ configDir, exe }).done;
    expect(outcome.code).toBe(0);
    expect(outcome.ok).toBe(false);
    expect(outcome.email).toBeUndefined();
  });

  it('keeps the sign-in URL when the CLI fails, so it can be opened by hand', async () => {
    const { configDir, exe } = stubClaude({ exitCode: 1, signsIn: false });
    const outcome = await startClaudeLogin({ configDir, exe }).done;
    expect(outcome.ok).toBe(false);
    expect(outcome.code).toBe(1);
    expect(outcome.url).toBe(URL_LINE);
  });

  it('resolves rather than hanging when the user cancels a sign-in nobody finished', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'ph-claude-login-'));
    const exe = join(dir, 'claude');
    writeFileSync(exe, '#!/bin/sh\necho waiting\nsleep 120\n');
    chmodSync(exe, 0o755);
    const run = startClaudeLogin({ configDir: dir, exe });
    run.cancel();
    const outcome = await run.done;
    expect(outcome.ok).toBe(false);
    expect(outcome.code).toBeNull();
  });

  it('gives up on its own once the timeout passes, instead of leaving a child behind', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'ph-claude-login-'));
    const exe = join(dir, 'claude');
    writeFileSync(exe, '#!/bin/sh\nsleep 120\n');
    chmodSync(exe, 0o755);
    const outcome = await startClaudeLogin({ configDir: dir, exe, timeoutMs: 50 }).done;
    expect(outcome.ok).toBe(false);
    expect(outcome.code).toBeNull();
  });

  it('reports a missing binary as a failed sign-in rather than throwing', async () => {
    const outcome = await startClaudeLogin({
      configDir: mkdtempSync(join(tmpdir(), 'ph-account-')),
      exe: '/nonexistent/claude',
    }).done;
    expect(outcome.ok).toBe(false);
  });
});
