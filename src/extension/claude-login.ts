/**
 * SIGNING A SECOND CLAUDE ACCOUNT IN, from the panel, through the browser.
 *
 * Claude Code holds one account per config directory, so an extra account is an extra directory
 * (see `scanClaudeAccountDirs`). Getting a sign-in INTO that directory used to be the user's job:
 * open a terminal, `claude`, `/login`. It does not have to be. Measured on 2.1.275:
 *
 *   CLAUDE_CONFIG_DIR=<dir> claude auth login --claudeai
 *
 * opens the browser by itself, prints `If the browser didn't open, visit: <url>`, listens on a
 * loopback port for the code the browser sends back, and exits 0 saying `Login successful.` — with
 * NOTHING typed at it. It behaves the same with stdin closed and stdout a pipe, which is what lets
 * the extension host run it in the background and just show progress.
 *
 * The approval itself still happens in the user's browser, as their browser session. This module
 * spawns a process and reads its stdout; it never handles a credential, and the token it produces
 * is written by the CLI into that directory and read back only for the account's email.
 *
 * Kept free of `vscode` so the command shape, the URL scrape and the outcome can be asserted on
 * directly — `claude-login.test.ts` drives it against a stub CLI.
 */
import { spawn as nodeSpawn } from '../shared/low-priority.ts';
import { claudeDirIdentity } from './backends/claude-accounts.ts';

/** How long a sign-in may sit unfinished before the child is killed. The browser round trip is
 *  seconds when the user is already signed in there, and minutes when they have to pick an
 *  account and approve — so this is generous, and the caller can cancel sooner. */
export const LOGIN_TIMEOUT_MS = 5 * 60_000;

/** What `claude auth login` is run as for one account directory. `--claudeai` picks the
 *  subscription flow (the default, stated anyway so a CLI default change cannot silently move an
 *  account onto console billing); `--email` only pre-fills the address on the login page. The
 *  account is chosen by CLAUDE_CONFIG_DIR and nothing else, exactly as it is for a worker. */
export function claudeLoginCommand(
  exe: string,
  configDir: string,
  email?: string,
): { args: string[]; cmd: string; env: Record<string, string> } {
  const args = ['auth', 'login', '--claudeai'];
  if (email) args.push('--email', email);
  return { cmd: exe, args, env: configDir ? { CLAUDE_CONFIG_DIR: configDir } : {} };
}

/** The sign-in page URL out of the CLI's own output, for the "the browser did not open" case.
 *  The line is plain when stdout is a pipe (how the host runs it) and wrapped in an OSC-8
 *  hyperlink when it is a terminal. The wrapper carries the URL a SECOND time, as the escape's
 *  target, immediately before the visible one and with nothing between them — so the whole escape
 *  is dropped rather than unwrapped, or the match runs the two together into one unusable link. */
export function signInUrl(output: string): null | string {
  const plain = output
    // eslint-disable-next-line no-control-regex -- OSC-8 hyperlink wrapper, only ever from a tty
    .replace(/\x1b]8;;.*?(?:\x07|\x1b\\)/g, '')
    // eslint-disable-next-line no-control-regex -- CSI sequences around the same line
    .replace(/\x1b\[[0-9;]*[A-Za-z]/g, '');
  return /https:\/\/\S*oauth\S*/.exec(plain)?.[0] ?? null;
}

/** How a finished sign-in attempt is reported. `ok` is the CLI exiting 0 AND the directory really
 *  carrying an account afterwards — an exit code alone would call a half-written directory signed
 *  in. `url` is kept either way: on failure it is what the user is offered to open by hand. */
export interface LoginOutcome {
  code: null | number;
  email?: string;
  ok: boolean;
  org?: string;
  output: string;
  url?: string;
}

export interface LoginRun {
  /** Stop waiting and kill the child. The browser tab is left alone; nothing is written. */
  cancel: () => void;
  done: Promise<LoginOutcome>;
}

/**
 * Run the browser sign-in for one config directory. Resolves when the CLI exits, when the caller
 * cancels, or when the timeout expires — never rejects, because every one of those is an outcome
 * the panel has something to say about.
 */
export function startClaudeLogin(opts: {
  configDir: string;
  email?: string;
  exe: string;
  /** Called once, as soon as the CLI prints its sign-in URL, so the panel can offer it. */
  onUrl?: (url: string) => void;
  spawnFn?: typeof nodeSpawn;
  timeoutMs?: number;
}): LoginRun {
  const { args, cmd, env } = claudeLoginCommand(opts.exe, opts.configDir, opts.email);
  const child = (opts.spawnFn ?? nodeSpawn)(cmd, args, {
    // Stdin is closed on purpose: the paste prompt is a fallback for a browser that cannot reach
    // the loopback callback, and leaving it open would only hold a dead child alive.
    stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, ...env },
  });
  let output = '';
  let url: string | undefined;
  const sawOutput = (chunk: Buffer | string): void => {
    output += String(chunk);
    if (url) return;
    const found = signInUrl(output);
    if (!found) return;
    url = found;
    opts.onUrl?.(found);
  };
  child.stdout?.on('data', sawOutput);
  child.stderr?.on('data', sawOutput);

  let settle: (o: LoginOutcome) => void = () => undefined;
  const done = new Promise<LoginOutcome>(resolve => {
    settle = resolve;
  });
  let finished = false;
  const finish = (code: null | number): void => {
    if (finished) return;
    finished = true;
    clearTimeout(timer);
    const identity = claudeDirIdentity(opts.configDir);
    settle({ code, ok: code === 0 && identity !== null, output, url, ...identity });
  };
  const stop = (): void => {
    if (finished) return;
    try {
      child.kill();
    } catch {
      /* already gone */
    }
    finish(null);
  };
  const timer = setTimeout(stop, opts.timeoutMs ?? LOGIN_TIMEOUT_MS);
  child.on('error', () => {
    finish(null);
  });
  child.on('close', code => {
    finish(code);
  });
  return { cancel: stop, done };
}
