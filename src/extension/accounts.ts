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
 * Each backend lists its own accounts (`AgentBackend.accounts`), and they are not symmetric: one
 * may report a real user per config directory, another a single sign-in with no user at all. This
 * module holds what is the same for all of them: what gets stored, how an old profile is adopted,
 * and which added account directory may be deleted.
 */
import { join } from 'node:path';
import type { DiscoveredAccount, Profile } from '../shared/protocol.ts';
import { backendFor } from './backends/index.ts';

/**
 * The profile that gets PERSISTED for one account — the whole of "use this account". The account
 * identity is not decoration here: `name` is the account's stable id, `configDir` is what the CLI
 * is actually run with, and `account` is the identity label to show. `models: []` is deliberate:
 * model and effort are per-lane settings chosen on the Board, not part of what a profile IS (see
 * the answer recorded on task w0nuexl0y3zb8hw4jpsi), and an empty list means "whatever the CLI's
 * live roster offers" in `resolveAssignments`.
 */
export function storedProfile(acc: DiscoveredAccount): Profile {
  return { name: acc.id, backend: acc.backend, models: [], account: acc.label, ...dirPart(acc) };
}

/**
 * What happens to a profile stored BEFORE profiles were account-bound (the tool-first era, where a
 * profile was a typed slot with no account on it): it still loads, it keeps its stored name, and it
 * is ADOPTED onto the account its backend says it always ran as (`legacyAccountId`). Nothing is
 * renamed and nothing is dropped, because the stored name is the join key every `RoleBinding` and
 * `activeProfile` already points at; renaming it would unbind the user's roles.
 *
 * A profile that already carries an account is returned untouched apart from a refreshed label, so
 * a changed email shows as the new email without changing the key.
 */
export function adoptStoredProfile(raw: Profile, accounts: DiscoveredAccount[]): Profile {
  const byId = new Map(accounts.map(a => [a.id, a]));
  const exact = byId.get(raw.name);
  if (exact) return { ...raw, account: exact.label, ...dirPart(exact) };
  const adopted = byId.get(backendFor(raw).legacyAccountId(raw));
  if (!adopted) return raw;
  return { ...raw, account: raw.account ?? adopted.label, ...dirPart(adopted) };
}

function dirPart(acc: DiscoveredAccount): Pick<Profile, 'configDir'> {
  return acc.configDir === undefined ? {} : { configDir: acc.configDir };
}

/**
 * The config directory an ADDED account id names — and null for anything that must not be deleted
 * or pointed at.
 *
 * Deleting an account means deleting a directory, so the id is the ONLY thing that travels from
 * the panel and the path is derived here rather than sent. Null covers every case that is not one
 * of the extension's own accounts: the CLI's own sign-in (`<backend>:default`, which is not the
 * extension's to remove), another backend's row, and any name carrying a separator or a dot
 * segment that could climb out of the root.
 */
export function addedAccountDir(root: string, backend: string, accountId: string): null | string {
  const prefix = `${backend}:`;
  const name = accountId.startsWith(prefix) ? accountId.slice(prefix.length) : '';
  if (name === '' || name === 'default') return null;
  if (!/^[a-z0-9._-]+$/.test(name) || name === '.' || name === '..') return null;
  return join(root, name);
}

/** A typed account name reduced to something safe to be a directory name, and never empty — it is
 *  also the account's stable profile key (`<backend>:<name>`), so it must not carry separators. */
export function accountDirName(name: string): string {
  return (
    name
      .trim()
      .toLowerCase()
      .replace(/[^a-z0-9._-]+/g, '-')
      .replace(/^[-.]+|[-.]+$/g, '')
      .slice(0, 40) || 'account'
  );
}
