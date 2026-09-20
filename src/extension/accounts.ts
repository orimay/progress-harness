/**
 * WHICH ACCOUNTS THIS MACHINE CAN RUN WORKERS AS — enumerated, never typed.
 *
 * The Profiles surface used to be tool-first: you added a profile SLOT, typed a name for it, and
 * then told it which backend it used — even though the CLIs are installed right here and their
 * sign-ins are readable. So this module inverts it. A profile is not a slot the user invents; a
 * profile IS one (CLI, account) pair that already exists on this machine, and the only act left to
 * the user is "use this one".
 *
 * That has one structural consequence worth stating, because the rest of the host depends on it:
 * `Profile.name` is still the join key for `RoleBinding.profile` and `progressHarness.activeProfile`
 * (see `resolveAssignments`), so the name cannot go away — it becomes DERIVED. It is the account's
 * stable id (`claude:default`, `claude:<config-dir-name>`, `opencode`), NOT the email: an email
 * is a label and labels change, while a role binding pointing at a renamed key would silently stop
 * resolving.
 *
 * The two backends are NOT symmetric and this module does not pretend they are:
 *   - `claude` reports a real user identity. The CLI's current sign-in carries an email
 *     (`~/.claude.json` `oauthAccount.emailAddress`, also printed by `claude auth status`), and so
 *     does every ADDITIONAL account, each of which is one whole config directory of its own.
 *
 *     A second Claude account is a CONFIG DIRECTORY, not a named credential profile. Measured on
 *     claude 2.1.275 (2026-09-19): there is no `--profile` flag at all (`claude --profile foo -p hi`
 *     prints `error: unknown option '--profile'`) and `~/.claude/profiles` does not exist, so the
 *     credential-profile discovery this module used to do could only ever return nothing. What does
 *     work is `CLAUDE_CONFIG_DIR=<dir> claude …`: that dir gets its own `.claude.json`, its own
 *     sessions, and its own sign-in, while the default config stays untouched. So each extra
 *     account is a directory under `~/.claude-accounts`, signed in once by the user, and running a
 *     worker as it means setting `CLAUDE_CONFIG_DIR` — never passing a flag.
 *   - `opencode` reports NO user account at all. Its `auth.json` is `{ <provider>: { type, key } }`
 *     — provider credentials, no email, no user. So opencode gets exactly ONE row (the CLI's own
 *     sign-in) labelled with the providers it is authenticated to, and the row says so in words
 *     rather than inventing a person-shaped account to keep the two columns looking alike.
 *
 * Pure on purpose, like `tracker-roots.ts`: the filesystem/CLI probing is injected as `AccountScanIo`
 * so enumeration, the stored shape, and the legacy-profile adoption are all testable without
 * `vscode` (which `profiles.ts` imports, and which this suite cannot load).
 *
 * NO CREDENTIAL MATERIAL passes through here. The io reads exactly one field per account — the
 * identity label — and never the token beside it.
 */
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import type { DiscoveredAccount, Profile, ProfileBackend } from '../shared/protocol.ts';

/** The id given to the claude CLI's current sign-in (the one with no config directory of its own). */
export const CLAUDE_DEFAULT_ID = 'claude:default';

/** The id given to the single opencode CLI sign-in. */
export const OPENCODE_ID = 'opencode';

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
    const acc = (
      JSON.parse(readFileSync(join(dir, '.claude.json'), 'utf8')) as {
        oauthAccount?: { emailAddress?: string; organizationName?: string };
      }
    ).oauthAccount;
    return acc ? { email: acc.emailAddress, org: acc.organizationName } : null;
  } catch {
    return null;
  }
}

/**
 * The config directory an ADDED Claude account id names — and null for anything that must not be
 * deleted or pointed at.
 *
 * Deleting an account means deleting a directory, so the id is the ONLY thing that travels from
 * the panel and the path is derived here rather than sent. Null covers every case that is not one
 * of the extension's own accounts: the CLI's current sign-in (`claude:default`, which lives in
 * `~/.claude` and is not the extension's to remove), an opencode row, and any name carrying a
 * separator or a dot segment that could climb out of the root.
 */
export function addedAccountDir(root: string, accountId: string): null | string {
  const name = accountId.startsWith('claude:') ? accountId.slice('claude:'.length) : '';
  if (name === '' || accountId === CLAUDE_DEFAULT_ID) return null;
  if (!/^[a-z0-9._-]+$/.test(name) || name === '.' || name === '..') return null;
  return join(root, name);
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
export function scanClaudeAccountDirs(root: string): ClaudeAccountDir[] {
  const out: ClaudeAccountDir[] = [];
  let names: string[];
  try {
    names = readdirSync(root).sort();
  } catch {
    return out; // no accounts root yet — the user has not added one
  }
  for (const name of names) {
    const dir = join(root, name);
    try {
      if (!statSync(dir).isDirectory()) continue;
    } catch {
      continue;
    }
    // Not signed in yet (or unreadable) reads as null — the directory is still an
    // account-in-waiting, and the panel says so in the row.
    const identity = claudeDirIdentity(dir);
    out.push({ name, dir, email: identity?.email, org: identity?.org });
  }
  return out;
}

/** How account discovery looks at this machine. Faked wholesale in tests. */
export interface AccountScanIo {
  /** Whether this backend's CLI resolves on this machine. Undetected CLIs are not offered at all. */
  detected: (backend: ProfileBackend) => boolean;
  /** The claude CLI's CURRENT sign-in, or null when it is signed out. Identity fields only. */
  claudeSignIn: () => null | { email?: string; org?: string };
  /** Additional claude accounts, one per config directory under `~/.claude-accounts`. Identity
   *  fields only, plus the directory a worker runs with as `CLAUDE_CONFIG_DIR`. */
  claudeConfigDirs: () => ClaudeAccountDir[];
  /** Provider keys opencode is authenticated to — the KEYS of `auth.json`, never its values. */
  opencodeProviders: () => string[];
}

/** The stable profile key for one claude account directory (`''` = the CLI's current sign-in). */
export function claudeAccountId(accountName: string): string {
  return accountName === '' ? CLAUDE_DEFAULT_ID : `claude:${accountName}`;
}

/**
 * Every account this machine can run a worker as, in the order the panel shows them: the detected
 * CLIs in a fixed order, and within claude the current sign-in first, then each additional account
 * directory. A CLI that is not installed contributes nothing — the panel then has no group for it,
 * which is the honest rendering of "this tool is not on this machine".
 *
 * An account directory with no identity in it yet is still listed, labelled by its directory name
 * and saying in its own words that it is waiting to be signed in. Hiding it would be worse: the
 * user just made that directory from this panel, and a row that vanishes reads as a failure rather
 * than as the one manual step (`claude` + `/login` in that dir) only they can do.
 */
export function enumerateAccounts(io: AccountScanIo): DiscoveredAccount[] {
  const out: DiscoveredAccount[] = [];
  if (io.detected('claude')) {
    const signIn = io.claudeSignIn();
    if (signIn) {
      out.push({
        backend: 'claude',
        id: CLAUDE_DEFAULT_ID,
        label: signIn.email ?? 'signed-in Claude account',
        detail: signIn.org
          ? `the account Claude Code is signed in as right now, in ${signIn.org}`
          : 'the account Claude Code is signed in as right now',
        claudeConfigDir: '',
      });
    }
    for (const a of io.claudeConfigDirs()) {
      out.push({
        backend: 'claude',
        id: claudeAccountId(a.name),
        label: a.email ?? a.name,
        detail: a.email
          ? `a second Claude account, signed in${a.org ? ` in ${a.org}` : ''} under its own config directory ${a.dir} — workers run as it with CLAUDE_CONFIG_DIR set to that directory`
          : `a Claude config directory (${a.dir}) that nobody has signed in yet — press Add an account with the name ${a.name} to run its browser sign-in again, and this row shows that account's email`,
        claudeConfigDir: a.dir,
      });
    }
  }
  if (io.detected('opencode')) {
    const providers = io.opencodeProviders();
    out.push({
      backend: 'opencode',
      id: OPENCODE_ID,
      label: 'opencode CLI sign-in',
      detail: providers.length
        ? `opencode reports no user account, only the providers it is signed in to: ${providers.join(', ')}`
        : 'opencode reports no user account, and it is not signed in to any provider yet',
    });
  }
  return out;
}

/**
 * The profile that gets PERSISTED for one account — the whole of "use this account". The account
 * identity is not decoration here: `name` is the account's stable id, `claudeConfigDir` is what the
 * CLI is actually run with (as `CLAUDE_CONFIG_DIR`), and `account` is the identity label to show. `models: []` is
 * deliberate: model and effort are per-lane settings chosen on the Board, not part of what a
 * profile IS (see the answer recorded on task w0nuexl0y3zb8hw4jpsi), and an empty list means
 * "whatever the CLI's live roster offers" in `resolveAssignments`.
 */
export function storedProfile(acc: DiscoveredAccount): Profile {
  const stored: Profile = { name: acc.id, backend: acc.backend, models: [], account: acc.label };
  if (acc.backend === 'claude') stored.claudeConfigDir = acc.claudeConfigDir ?? '';
  return stored;
}

/**
 * What happens to a profile stored BEFORE profiles were account-bound (the tool-first era, where a
 * profile was a typed slot with no account on it): it still loads, it keeps its stored name, and it
 * is ADOPTED onto its CLI's default account — which is the account it was already running as, since
 * `planWorker` sets no `CLAUDE_CONFIG_DIR` without a `claudeConfigDir`. Nothing is renamed and
 * nothing is dropped, because the stored name is the join key every `RoleBinding` and
 * `activeProfile` already points at; renaming it would unbind the user's roles.
 *
 * A profile that already carries an account is returned untouched apart from a refreshed label, so
 * a changed email shows as the new email without changing the key.
 */
export function adoptStoredProfile(raw: Profile, accounts: DiscoveredAccount[]): Profile {
  const byId = new Map(accounts.map(a => [a.id, a]));
  const exact = byId.get(raw.name);
  if (exact) return { ...raw, account: exact.label, ...claudePart(exact) };
  const fallbackId =
    raw.backend === 'opencode' ? OPENCODE_ID : claudeAccountId(claudeAccountName(raw));
  const adopted = byId.get(fallbackId);
  if (!adopted) return raw;
  return { ...raw, account: raw.account ?? adopted.label, ...claudePart(adopted) };
}

function claudePart(acc: DiscoveredAccount): Pick<Profile, 'claudeConfigDir'> {
  return acc.backend === 'claude' ? { claudeConfigDir: acc.claudeConfigDir ?? '' } : {};
}

/** The account name behind a stored claude profile, for the fallback lookup: the last segment of
 *  its config directory, or `''` when it has none (the CLI's own default config). */
function claudeAccountName(raw: Profile): string {
  const dir = raw.claudeConfigDir ?? '';
  return dir === '' ? '' : (dir.split('/').filter(Boolean).pop() ?? '');
}
