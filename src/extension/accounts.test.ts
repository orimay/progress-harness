import { describe, expect, it } from 'vitest';
import type { DiscoveredAccount, Profile } from '../shared/protocol.ts';
import {
  type AccountScanIo,
  addedAccountDir,
  adoptStoredProfile,
  CLAUDE_DEFAULT_ID,
  claudeAccountId,
  enumerateAccounts,
  OPENCODE_ID,
  storedProfile,
} from './accounts.ts';

/**
 * ACCOUNT-FIRST PROFILES — what a profile IS now, asserted where it is decided.
 *
 * The surface used to be tool-first: the user typed a slot name and declared a backend, so nothing
 * tied a profile to an account that actually exists. A profile is a (CLI, account) pair now, and
 * these cases pin the three things that made that true: which accounts a machine reports, what
 * gets PERSISTED when one is used, and what happens to the profiles stored before any of this.
 *
 * The fixture is deliberately the user's real situation — TWO claude accounts plus opencode —
 * because one CLI with one account cannot tell an account-first list from the old tool-first one:
 * both render exactly one row either way.
 */

const PERSONAL = 'personal@example.com';
const WORK = 'dmitrii@example-work.com';

const WORK_DIR = '/Users/x/.claude-accounts/work';

/** A machine with claude signed in as one account and holding a second in its own config
 *  directory, plus an installed opencode authenticated to one provider. */
const bothClis = (): AccountScanIo => ({
  detected: () => true,
  claudeSignIn: () => ({ email: PERSONAL, org: 'Personal' }),
  claudeConfigDirs: () => [{ name: 'work', dir: WORK_DIR, email: WORK, org: 'Work Inc' }],
  opencodeProviders: () => ['opencode-go'],
});

describe('enumerateAccounts', () => {
  it('reports every claude account — the current sign-in AND each config directory', () => {
    const accounts = enumerateAccounts(bothClis());
    const claude = accounts.filter(a => a.backend === 'claude');
    expect(claude.map(a => a.label)).toEqual([PERSONAL, WORK]);
    // Two accounts under ONE CLI is the whole point: the ids differ, so each gets its own profile.
    expect(claude.map(a => a.id)).toEqual([CLAUDE_DEFAULT_ID, 'claude:work']);
    // The second account is a CONFIG DIRECTORY, not a flag: the CLI has none (claude 2.1.275
    // answers `unknown option '--profile'`), so this path is the only thing that can run it.
    expect(claude.map(a => a.claudeConfigDir)).toEqual(['', WORK_DIR]);
    // Each row says where it came from, in words — that text is the row's tooltip.
    expect(claude[0].detail).toContain('signed in as right now');
    expect(claude[1].detail).toContain(WORK_DIR);
    expect(claude[1].detail).toContain('CLAUDE_CONFIG_DIR');
  });

  it('gives opencode exactly one row and says it reports no user account', () => {
    const accounts = enumerateAccounts(bothClis());
    const opencode = accounts.filter(a => a.backend === 'opencode');
    expect(opencode).toHaveLength(1);
    expect(opencode[0].id).toBe(OPENCODE_ID);
    // No invented person-shaped account: the row's own words name the providers instead.
    expect(opencode[0].detail).toContain('no user account');
    expect(opencode[0].detail).toContain('opencode-go');
    expect(opencode[0].claudeConfigDir).toBeUndefined();
  });

  it('still lists an account directory nobody has signed in yet, and says so', () => {
    const io: AccountScanIo = {
      ...bothClis(),
      claudeConfigDirs: () => [{ name: 'work', dir: WORK_DIR }],
    };
    const [, pending] = enumerateAccounts(io).filter(a => a.backend === 'claude');
    // Labelled by its directory name, because there is no email to label it with YET. Hiding the
    // row would hide the one step only the user can do.
    expect(pending.label).toBe('work');
    expect(pending.id).toBe('claude:work');
    expect(pending.claudeConfigDir).toBe(WORK_DIR);
    expect(pending.detail).toContain('nobody has signed in yet');
  });

  it('offers nothing for a CLI that is not installed', () => {
    const io: AccountScanIo = { ...bothClis(), detected: b => b === 'claude' };
    expect(enumerateAccounts(io).map(a => a.backend)).toEqual(['claude', 'claude']);
  });

  it('offers no claude row at all when the CLI is installed but signed out', () => {
    const io: AccountScanIo = {
      detected: b => b === 'claude',
      claudeSignIn: () => null,
      claudeConfigDirs: () => [],
      opencodeProviders: () => [],
    };
    expect(enumerateAccounts(io)).toEqual([]);
  });
});

describe('storedProfile — the value that is persisted', () => {
  it('carries the account identity, and derives the key from the account rather than a typed name', () => {
    const [, work] = enumerateAccounts(bothClis()).filter(a => a.backend === 'claude');
    // This object IS what `useAccount` writes into `progressHarness.profiles`.
    expect(storedProfile(work)).toEqual({
      name: 'claude:work',
      backend: 'claude',
      claudeConfigDir: WORK_DIR,
      account: WORK,
      models: [],
    });
  });

  it('stores the opencode sign-in without a claude credential profile', () => {
    const opencode = enumerateAccounts(bothClis()).find(a => a.backend === 'opencode')!;
    const stored = storedProfile(opencode);
    expect(stored).toEqual({
      name: OPENCODE_ID,
      backend: 'opencode',
      account: opencode.label,
      models: [],
    });
    expect('claudeConfigDir' in stored).toBe(false);
  });

  it('gives the user all three of their accounts, each as its own profile', () => {
    const stored = enumerateAccounts(bothClis()).map(storedProfile);
    expect(stored.map(p => p.name)).toEqual([CLAUDE_DEFAULT_ID, 'claude:work', OPENCODE_ID]);
    // Model and effort are per-lane settings, not identity: a profile stores no model list, so the
    // same account used with two models stays ONE profile.
    expect(stored.every(p => p.models.length === 0)).toBe(true);
  });
});

describe('adoptStoredProfile — profiles stored before profiles were account-bound', () => {
  const accounts = (): DiscoveredAccount[] => enumerateAccounts(bothClis());

  it('still loads an account-less profile, keeps its name, and binds it to the CLI it ran as', () => {
    const legacy: Profile = { name: 'default', backend: 'claude', models: ['claude-sonnet-4-5'] };
    const adopted = adoptStoredProfile(legacy, accounts());
    // The name is the join key every RoleBinding/activeProfile points at — renaming it would
    // silently unbind the user's roles, so it is kept exactly.
    expect(adopted.name).toBe('default');
    // It is bound to the account it was ALREADY running as: no CLAUDE_CONFIG_DIR = the CLI's own
    // default config, i.e. the current sign-in (see `workerCommand`).
    expect(adopted.claudeConfigDir).toBe('');
    expect(adopted.account).toBe(PERSONAL);
    expect(adopted.models).toEqual(['claude-sonnet-4-5']);
  });

  it('adopts a legacy opencode profile onto the single opencode sign-in', () => {
    const legacy: Profile = { name: 'cheap', backend: 'opencode', models: [] };
    expect(adoptStoredProfile(legacy, accounts()).account).toBe('opencode CLI sign-in');
  });

  it('refreshes the label of an account-bound profile without changing its key', () => {
    const stored = storedProfile(accounts()[1]);
    const renamedEmail: DiscoveredAccount[] = accounts().map(a =>
      a.id === 'claude:work' ? { ...a, label: 'new-address@example-work.com' } : a,
    );
    const adopted = adoptStoredProfile(stored, renamedEmail);
    expect(adopted.name).toBe('claude:work');
    expect(adopted.account).toBe('new-address@example-work.com');
  });

  it('leaves a profile whose CLI reports nothing exactly as stored', () => {
    const orphan: Profile = { name: 'gone', backend: 'claude', models: [] };
    expect(adoptStoredProfile(orphan, [])).toEqual(orphan);
  });
});

describe('claudeAccountId', () => {
  it('names the current sign-in without pretending it has a config directory of its own', () => {
    expect(claudeAccountId('')).toBe(CLAUDE_DEFAULT_ID);
    expect(claudeAccountId('work')).toBe('claude:work');
  });
});

describe('which directory the panel is allowed to delete', () => {
  const ROOT = '/Users/x/.claude-accounts';

  it('resolves an account this panel added to the directory it made for it', () => {
    expect(addedAccountDir(ROOT, 'claude:work')).toBe(`${ROOT}/work`);
  });

  it('refuses the sign-in the panel never created a directory for', () => {
    // Deleting this one would sign the user out of their own Claude Code, from a row that only
    // ever meant "the account you are already using".
    expect(addedAccountDir(ROOT, CLAUDE_DEFAULT_ID)).toBeNull();
  });

  it('refuses an account that is not a Claude config directory at all', () => {
    expect(addedAccountDir(ROOT, OPENCODE_ID)).toBeNull();
    expect(addedAccountDir(ROOT, 'work')).toBeNull();
  });

  it('refuses any id that could reach outside the accounts root', () => {
    // The webview sends an id, never a path: the path is derived here, so a crafted id must not be
    // able to name a directory the panel did not make.
    expect(addedAccountDir(ROOT, 'claude:..')).toBeNull();
    expect(addedAccountDir(ROOT, 'claude:../../.claude')).toBeNull();
    expect(addedAccountDir(ROOT, 'claude:work/../..')).toBeNull();
    expect(addedAccountDir(ROOT, 'claude:/etc')).toBeNull();
    expect(addedAccountDir(ROOT, 'claude:')).toBeNull();
  });
});
