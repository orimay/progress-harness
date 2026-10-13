/**
 * THE CLAUDE ACCOUNTS ON THIS MACHINE — the claude half of `accounts.ts`.
 *
 * claude reports a real user identity. The CLI's current sign-in carries an email
 * (`~/.claude.json` `oauthAccount.emailAddress`, also printed by `claude auth status`), and so does
 * every ADDITIONAL account, each of which is one whole config directory of its own.
 *
 * A second Claude account is a CONFIG DIRECTORY, not a named credential profile. Measured on
 * claude 2.1.275 (2026-09-19): there is no `--profile` flag at all (`claude --profile foo -p hi`
 * prints `error: unknown option '--profile'`) and `~/.claude/profiles` does not exist. What does
 * work is `CLAUDE_CONFIG_DIR=<dir> claude …`: that dir gets its own `.claude.json`, its own
 * sessions, and its own sign-in, while the default config stays untouched. So each extra account is
 * a directory under `~/.claude-accounts`, signed in once by the user, and running a worker as it
 * means setting `CLAUDE_CONFIG_DIR` — never passing a flag.
 *
 * NO CREDENTIAL MATERIAL passes through here. Exactly one field per account is read — the identity
 * label — and never the token beside it.
 */
import { type Dirent, readFileSync } from 'node:fs';
import { readdir, readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import type { DiscoveredAccount } from '../../shared/protocol.ts';

/** The id given to the claude CLI's current sign-in (the one with no config directory of its own). */
export const CLAUDE_DEFAULT_ID = 'claude:default';

/** One extra Claude account: a config directory, plus whatever identity that directory's own
 *  `.claude.json` carries. No identity yet = nobody has signed it in yet. */
export interface ClaudeAccountDir {
  /** The directory's name, which is also the account's key (`claude:<name>`). */
  name: string;
  /** Absolute path — the value `CLAUDE_CONFIG_DIR` gets for this account's workers. */
  dir: string;
  email?: string;
  org?: string;
}

/** The account ONE config directory is signed in as, from the `oauthAccount` its own
 *  `.claude.json` carries. Identity fields only: that file also holds live tokens, and nothing
 *  else in it is read, logged or put on the wire. Null when nobody has signed the directory in.
 *  Also what `startClaudeLogin` checks after a sign-in, so both halves agree on what signed-in
 *  means. */
export function claudeDirIdentity(dir: string): null | { email?: string; org?: string } {
  try {
    return identityOf(readFileSync(join(dir, '.claude.json'), 'utf8'));
  } catch {
    return null;
  }
}

/** The `oauthAccount` identity in one `.claude.json`'s text; null when nobody is signed in. */
function identityOf(json: string): null | { email?: string; org?: string } {
  const acc = (
    JSON.parse(json) as { oauthAccount?: { emailAddress?: string; organizationName?: string } }
  ).oauthAccount;
  return acc ? { email: acc.emailAddress, org: acc.organizationName } : null;
}

/** `claudeDirIdentity` off the host thread: a `.claude.json` read held a reloading window 228 ms
 *  (harness.log, 2026-10-13T17:17Z). */
async function readIdentity(file: string): Promise<null | { email?: string; org?: string }> {
  try {
    return identityOf(await readFile(file, 'utf8'));
  } catch {
    return null;
  }
}

/**
 * The extra Claude accounts under one root directory — the whole of config-dir discovery.
 *
 * This REPLACES the credential-profile scan the panel used to do. That scan read
 * `~/.claude/profiles/*` for a Claude Code feature that does not exist (measured on 2.1.275,
 * 2026-09-19: the directory is absent and the CLI has no `--profile` flag), so it could only ever
 * return nothing and the panel could only ever show one Claude account.
 *
 * The identity is read from `<dir>/.claude.json`'s `oauthAccount`, which is where a sign-in made
 * with `CLAUDE_CONFIG_DIR=<dir>` writes it. Note it is INSIDE the directory here, unlike the
 * default account, whose json sits at `~/.claude.json` beside its `~/.claude` config directory —
 * that asymmetry is the CLI's, and reading the wrong one of the two finds nothing.
 *
 * ONE field is taken from a file that also holds live tokens: the email (and the org beside it)
 * that identifies the account. Nothing else from it is kept, logged or put on the wire.
 */
export async function scanClaudeAccountDirs(root: string): Promise<ClaudeAccountDir[]> {
  let entries: Dirent[];
  try {
    entries = await readdir(root, { withFileTypes: true });
  } catch {
    return []; // no accounts root yet — the user has not added one
  }
  const names = entries
    .filter(e => e.isDirectory())
    .map(e => e.name)
    .sort();
  return Promise.all(
    names.map(async name => {
      const dir = join(root, name);
      // Not signed in yet (or unreadable) reads as null — the directory is still an
      // account-in-waiting, and the panel says so in the row.
      const identity = await readIdentity(join(dir, '.claude.json'));
      return { name, dir, email: identity?.email, org: identity?.org };
    }),
  );
}

/** The stable profile key for one claude account directory (`''` = the CLI's current sign-in). */
export function claudeAccountId(accountName: string): string {
  return accountName === '' ? CLAUDE_DEFAULT_ID : `claude:${accountName}`;
}

/** Where the extension keeps the EXTRA Claude accounts it made: one config directory per account.
 *  The default account is not in here — it lives in the CLI's own `~/.claude` and `~/.claude.json`,
 *  and is never touched. */
export function claudeAccountsRoot(): string {
  return join(homedir(), '.claude-accounts');
}

/**
 * The account the claude CLI is signed in as RIGHT NOW, read from `~/.claude.json`'s `oauthAccount`
 * — the same identity `claude auth status` prints. Read from the file rather than by running the
 * CLI because a snapshot is built on every tracker write and must not spawn a process to paint a
 * label. Returns null when signed out.
 */
export function claudeSignIn(): Promise<null | { email?: string; org?: string }> {
  return readIdentity(join(homedir(), '.claude.json'));
}

/** How claude account discovery looks at this machine. Faked wholesale in tests. */
export interface ClaudeAccountIo {
  /** The CLI's CURRENT sign-in, or null when it is signed out. Identity fields only. */
  signIn: () => null | { email?: string; org?: string };
  /** Additional accounts, one per config directory under `~/.claude-accounts`. */
  configDirs: () => ClaudeAccountDir[];
}

/** Every claude account on this machine, read from disk without blocking the host. */
export async function readClaudeAccounts(): Promise<DiscoveredAccount[]> {
  const [signIn, dirs] = await Promise.all([claudeSignIn(), scanClaudeAccountDirs(claudeAccountsRoot())]);
  return claudeAccounts({ signIn: () => signIn, configDirs: () => dirs });
}

/**
 * Every claude account, in panel order: the current sign-in first, then each additional account
 * directory.
 *
 * An account directory with no identity in it yet is still listed, labelled by its directory name
 * and saying in its own words that it is waiting to be signed in. Hiding it would be worse: the
 * user just made that directory from this panel, and a row that vanishes reads as a failure rather
 * than as the one manual step only they can do.
 */
export function claudeAccounts(io: ClaudeAccountIo): DiscoveredAccount[] {
  const out: DiscoveredAccount[] = [];
  const signIn = io.signIn();
  if (signIn) {
    out.push({
      backend: 'claude',
      id: CLAUDE_DEFAULT_ID,
      label: signIn.email ?? 'signed-in Claude account',
      detail: signIn.org
        ? `the account Claude Code is signed in as right now, in ${signIn.org}`
        : 'the account Claude Code is signed in as right now',
      configDir: '',
    });
  }
  for (const a of io.configDirs()) {
    out.push({
      backend: 'claude',
      id: claudeAccountId(a.name),
      label: a.email ?? a.name,
      detail: a.email
        ? `a second Claude account, signed in${a.org ? ` in ${a.org}` : ''} under its own config directory ${a.dir} — workers run as it with CLAUDE_CONFIG_DIR set to that directory`
        : `a Claude config directory (${a.dir}) that nobody has signed in yet — press Add an account with the name ${a.name} to run its browser sign-in again, and this row shows that account's email`,
      configDir: a.dir,
    });
  }
  return out;
}

/** The account a stored claude profile with no account on it ran as: its config directory's last
 *  segment, or the current sign-in when it has none. */
export function claudeLegacyAccountId(configDir: string | undefined): string {
  const dir = configDir ?? '';
  return claudeAccountId(dir === '' ? '' : (dir.split('/').filter(Boolean).pop() ?? ''));
}
