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
 * stable id (`claude:default`, `claude:<credential-profile>`, `opencode`), NOT the email: an email
 * is a label and labels change, while a role binding pointing at a renamed key would silently stop
 * resolving.
 *
 * The two backends are NOT symmetric and this module does not pretend they are:
 *   - `claude` reports a real user identity. The CLI's current sign-in carries an email
 *     (`~/.claude.json` `oauthAccount.emailAddress`, also printed by `claude auth status`), and any
 *     named credential profile under `~/.claude/profiles/*` carries its own.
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
import type { DiscoveredAccount, Profile, ProfileBackend } from '../shared/protocol.ts';

/** The id given to the claude CLI's current sign-in (the one with no named credential profile). */
export const CLAUDE_DEFAULT_ID = 'claude:default';

/** The id given to the single opencode CLI sign-in. */
export const OPENCODE_ID = 'opencode';

/** How account discovery looks at this machine. Faked wholesale in tests. */
export interface AccountScanIo {
  /** Whether this backend's CLI resolves on this machine. Undetected CLIs are not offered at all. */
  detected: (backend: ProfileBackend) => boolean;
  /** The claude CLI's CURRENT sign-in, or null when it is signed out. Identity fields only. */
  claudeSignIn: () => null | { email?: string; org?: string };
  /** Named claude credential profiles (`~/.claude/profiles/*`), identity fields only. */
  claudeProfiles: () => { name: string; email?: string }[];
  /** Provider keys opencode is authenticated to — the KEYS of `auth.json`, never its values. */
  opencodeProviders: () => string[];
}

/** The stable profile key for one claude credential profile (`''` = the CLI's current sign-in). */
export function claudeAccountId(claudeProfile: string): string {
  return claudeProfile === '' ? CLAUDE_DEFAULT_ID : `claude:${claudeProfile}`;
}

/**
 * Every account this machine can run a worker as, in the order the panel shows them: the detected
 * CLIs in a fixed order, and within claude the current sign-in first, then its named credential
 * profiles. A CLI that is not installed contributes nothing — the panel then has no group for it,
 * which is the honest rendering of "this tool is not on this machine".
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
        claudeProfile: '',
      });
    }
    for (const p of io.claudeProfiles()) {
      out.push({
        backend: 'claude',
        id: claudeAccountId(p.name),
        label: p.email ?? p.name,
        detail: `Claude Code credential profile “${p.name}” in ~/.claude/profiles`,
        claudeProfile: p.name,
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
 * identity is not decoration here: `name` is the account's stable id, `claudeProfile` is what the
 * CLI is actually run with, and `account` is the identity label to show. `models: []` is
 * deliberate: model and effort are per-lane settings chosen on the Board, not part of what a
 * profile IS (see the answer recorded on task w0nuexl0y3zb8hw4jpsi), and an empty list means
 * "whatever the CLI's live roster offers" in `resolveAssignments`.
 */
export function storedProfile(acc: DiscoveredAccount): Profile {
  const stored: Profile = { name: acc.id, backend: acc.backend, models: [], account: acc.label };
  if (acc.backend === 'claude') stored.claudeProfile = acc.claudeProfile ?? '';
  return stored;
}

/**
 * What happens to a profile stored BEFORE profiles were account-bound (the tool-first era, where a
 * profile was a typed slot with no account on it): it still loads, it keeps its stored name, and it
 * is ADOPTED onto its CLI's default account — which is the account it was already running as, since
 * `workerCommand` passes no `--profile` flag without a `claudeProfile`. Nothing is renamed and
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
    raw.backend === 'opencode' ? OPENCODE_ID : claudeAccountId(raw.claudeProfile ?? '');
  const adopted = byId.get(fallbackId);
  if (!adopted) return raw;
  return { ...raw, account: raw.account ?? adopted.label, ...claudePart(adopted) };
}

function claudePart(acc: DiscoveredAccount): Pick<Profile, 'claudeProfile'> {
  return acc.backend === 'claude' ? { claudeProfile: acc.claudeProfile ?? '' } : {};
}
