/**
 * IS THIS ACCOUNT ACTUALLY SIGNED IN? — asked of the CLI, not of a file.
 *
 * The panel used to answer this from `<dir>/.claude.json`'s `oauthAccount` (see
 * `claudeDirIdentity`), which is an identity and not a session: it is written at sign-in and it
 * SURVIVES a logout and an expiry. So a logged-out account directory kept showing its email, kept
 * being bindable to a lane, and every worker and judge run under it came back with the four words
 * `Not logged in · Please run /login` — measured 2026-09-21, when both added accounts
 * (`~/.claude-accounts/personal`, `~/.claude-accounts/work`) were logged out and the board said
 * nothing at all about it. The judge alone burned 26 calls in two minutes that way.
 *
 * `claude auth status --json` answers it properly, per `CLAUDE_CONFIG_DIR`, in about a tenth of a
 * second:
 *
 *     {"loggedIn":true,"authMethod":"claude.ai","email":"…","orgName":"…","subscriptionType":"team"}
 *
 * It reads a session and reports it; it is not a login and it never touches the browser. Nothing
 * but those four fields is kept — the same file carries live tokens, and none of them travel.
 *
 * Kept free of `vscode` so the command shape, the parse and the cache can be driven directly from
 * tests (`auth-status.test.ts`).
 */
import { execFile as nodeExecFile } from '../shared/low-priority.ts';

/** What one probe found. `unknown` is a real third answer: the CLI could not be run, or answered
 *  something this module will not guess at, and "we do not know" must never be painted as "logged
 *  out" — an account wrongly shown as signed out invites a sign-in nobody needed. */
export interface AuthStatus {
  state: 'in' | 'out' | 'unknown';
  email?: string;
  org?: string;
  /** Why the answer is `unknown`, for the tooltip and the log. Absent for in/out. */
  why?: string;
}

/** `claude auth status --json` for one config directory. `''` means the CLI's own default config
 *  (the account it is signed in as with no `CLAUDE_CONFIG_DIR` at all), so no variable is set. */
export function authStatusCommand(
  exe: string,
  configDir: string,
): { args: string[]; cmd: string; env: Record<string, string> } {
  return {
    cmd: exe,
    args: ['auth', 'status', '--json'],
    env: configDir ? { CLAUDE_CONFIG_DIR: configDir } : {},
  };
}

/**
 * Read the CLI's answer. Anything that is not a JSON object with a boolean `loggedIn` is
 * `unknown` — a CLI version that renames the field, prints a warning first, or answers in prose
 * has told us nothing, and the one thing worse than not knowing is being confidently wrong about
 * somebody's account.
 */
export function readAuthStatus(output: string): AuthStatus {
  const start = output.indexOf('{');
  const end = output.lastIndexOf('}');
  if (start === -1 || end <= start) return { state: 'unknown', why: 'the CLI printed no JSON' };
  let parsed: unknown;
  try {
    parsed = JSON.parse(output.slice(start, end + 1));
  } catch {
    return { state: 'unknown', why: 'the CLI printed JSON that could not be read' };
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    return { state: 'unknown', why: 'the CLI answered with something that is not a status object' };
  }
  const obj = parsed as { email?: unknown; loggedIn?: unknown; orgName?: unknown };
  if (typeof obj.loggedIn !== 'boolean') {
    return { state: 'unknown', why: 'the CLI answered without a "loggedIn" field' };
  }
  const email = typeof obj.email === 'string' && obj.email.trim() ? obj.email.trim() : undefined;
  const org =
    typeof obj.orgName === 'string' && obj.orgName.trim() ? obj.orgName.trim() : undefined;
  return obj.loggedIn ? { state: 'in', email, org } : { state: 'out' };
}

/** Run one probe. Never rejects: a CLI that is missing, hangs or crashes is `unknown` with the
 *  reason on it, and the caller paints that rather than a wrong verdict. */
export async function probeAuthStatus(
  exe: string,
  configDir: string,
  opts?: { execFileFn?: typeof nodeExecFile; timeoutMs?: number },
): Promise<AuthStatus> {
  const { args, cmd, env } = authStatusCommand(exe, configDir);
  const execFile = opts?.execFileFn ?? nodeExecFile;
  // The profile decides the account, not the window's own env — the same drop workers and judges
  // make, or a scratch window's CLAUDE_CONFIG_DIR paints every default-account profile signed out.
  const probeEnv: NodeJS.ProcessEnv = { ...process.env, ...env };
  if (!env.CLAUDE_CONFIG_DIR) delete probeEnv.CLAUDE_CONFIG_DIR;
  return new Promise<AuthStatus>(resolve => {
    execFile(
      cmd,
      args,
      {
        env: probeEnv,
        timeout: opts?.timeoutMs ?? PROBE_TIMEOUT_MS,
        // A status object is a few hundred bytes; anything past this is not one.
        maxBuffer: 256 * 1024,
      },
      (err, stdout, stderr) => {
        // THE EXIT CODE IS NOT THE ANSWER. Measured on 2.1.275: a logged-out directory answers
        // `{"loggedIn":false,…}` and can still exit non-zero, so the body is read first and the
        // error only matters when there is no body to read.
        const status = readAuthStatus(String(stdout));
        if (status.state !== 'unknown') {
          resolve(status);
          return;
        }
        if (err) {
          const detail = String(stderr).trim().split('\n').slice(-2).join(' ');
          resolve({
            state: 'unknown',
            why: `the CLI could not be asked (${err.message.split('\n')[0]}${detail ? `: ${detail}` : ''})`,
          });
          return;
        }
        resolve(status);
      },
    );
  });
}

/** How long a probe may take before it is `unknown`. It is a local file read behind a CLI start,
 *  so this is a "the binary is wedged" limit, not a budget. */
export const PROBE_TIMEOUT_MS = 10_000;

/** How long a probe's answer is reused. Long enough that painting the panel (which asks about
 *  every account at once) costs one round of probes rather than one per repaint, short enough that
 *  a sign-in the user just finished elsewhere shows up without a reload. `refresh` is the other
 *  half: anything that KNOWS the answer changed (a sign-in finishing, a worker being refused)
 *  drops the entry instead of waiting this out. */
export const AUTH_CACHE_MS = 60_000;

interface CacheEntry {
  at: number;
  inFlight?: Promise<AuthStatus>;
  status?: AuthStatus;
}

/**
 * The shared, cached view of who is signed in — one per extension host.
 *
 * Deduplicates concurrent probes for the same directory (the panel asks about every account in the
 * same tick) and holds each answer for `AUTH_CACHE_MS`.
 */
export class AuthStatusCache {
  private entries = new Map<string, CacheEntry>();
  private exe: () => string;
  private now: () => number;
  private probe: (exe: string, configDir: string) => Promise<AuthStatus>;

  constructor(opts: {
    /** Read late, not captured: the resolved `claude` path can change while the host runs. */
    exe: () => string;
    now?: () => number;
    /** The probe itself, injectable so the cache's behaviour can be driven without a CLI. */
    probe?: (exe: string, configDir: string) => Promise<AuthStatus>;
  }) {
    this.exe = opts.exe;
    this.now = opts.now ?? Date.now;
    this.probe = opts.probe ?? ((exe, dir) => probeAuthStatus(exe, dir));
  }

  /** The last known answer WITHOUT asking — what a snapshot is painted from. `undefined` = never
   *  probed, which the panel shows as nothing at all rather than as a claim about the account. */
  peek(configDir: string): AuthStatus | undefined {
    return this.entries.get(configDir)?.status;
  }

  /** The answer, probing if the cached one is stale or missing. */
  async get(configDir: string): Promise<AuthStatus> {
    const entry = this.entries.get(configDir);
    if (entry?.inFlight) return entry.inFlight;
    if (entry?.status && this.now() - entry.at < AUTH_CACHE_MS) return entry.status;
    const inFlight = this.probe(this.exe(), configDir).then(status => {
      this.entries.set(configDir, { at: this.now(), status });
      return status;
    });
    this.entries.set(configDir, { at: entry?.at ?? 0, status: entry?.status, inFlight });
    return inFlight;
  }

  /**
   * RECORD WHAT A RUN JUST PROVED, without spending a probe to be told it again.
   *
   * A worker or a judge that came back with `Not logged in · Please run /login` has answered this
   * question more directly than the probe can: the CLI refused to run as that account. Taken as an
   * ordinary cached answer, so it ages out after `AUTH_CACHE_MS` like any other and a sign-in the
   * user does in the meantime is picked up by the next probe — this never pins an account as out.
   */
  note(configDir: string, status: AuthStatus): void {
    this.entries.set(configDir, { at: this.now(), status });
  }

  /** Forget what we know about one directory (or all of them), because something that changes the
   *  answer just happened: a sign-in finished, or a run came back refused for auth. */
  refresh(configDir?: string): void {
    if (configDir === undefined) this.entries.clear();
    else this.entries.delete(configDir);
  }
}
