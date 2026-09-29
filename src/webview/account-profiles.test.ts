import { describe, expect, it } from 'vitest';
import type {
  BoardSnapshot,
  DiscoveredAccount,
  Profile,
} from '../shared/protocol.ts';
import { accountGroups, profileLabel, useAccountIntent } from './useBoard.ts';

/**
 * WHAT THE PROFILES PANEL PAINTS — one group per detected CLI, one row per discovered account.
 *
 * The rendering itself is proven in a real browser (the panel is a VSCode iframe); what is pinned
 * here is the data the rendering has no choice about, because that is where an account-first list
 * can quietly regress into the old tool-first one. Note the fixture: TWO claude accounts plus
 * opencode. With a single CLI and a single account both layouts render one row, so such a case
 * would assert nothing at all.
 */

const PERSONAL = 'personal@example.com';
const WORK = 'alex@example-work.com';

const ACCOUNTS: DiscoveredAccount[] = [
  {
    backend: 'claude',
    id: 'claude:default',
    label: PERSONAL,
    detail: 'the account Claude Code is signed in as right now',
    configDir: '',
  },
  {
    backend: 'claude',
    id: 'claude:work',
    label: WORK,
    detail:
      'a second Claude account, signed in under its own config directory /Users/x/.claude-accounts/work — workers run as it with CLAUDE_CONFIG_DIR set to that directory',
    configDir: '/Users/x/.claude-accounts/work',
  },
  {
    backend: 'opencode',
    id: 'opencode',
    label: 'opencode CLI sign-in',
    detail:
      'opencode reports no user account, only the providers it is signed in to: opencode-go',
  },
];

const dev = (
  profiles: Profile[],
  activeProfile = '',
): NonNullable<BoardSnapshot['dev']> => ({
  guideCmd: 'in-process tracker',
  model: 'claude-sonnet-4-5',
  profiles,
  laneChains: [],
  activeProfile,
  accounts: ACCOUNTS,
  disabledProfiles: [],
  observedIncapable: [],
  modelChoices: [],
  modelsLoading: false,
  backends: [
    { id: 'claude', label: 'Claude Code', path: '/usr/local/bin/claude', addsAccounts: true },
    { id: 'opencode', label: 'opencode', path: '/opt/homebrew/bin/opencode', addsAccounts: false },
  ],
  validateEnabled: false,
  watchEnabled: false,
  notifications: { allTasksDone: true, responses: true, questions: true },
});

describe('accountGroups', () => {
  /** The account-wide off switch is a fact ABOUT THE ROW, read from the snapshot where it is
   *  stored (`disabledProfiles`) so the row and the lane cards can never disagree about it. */
  it('marks a row whose account is switched off, and only that row', () => {
    const profiles: Profile[] = [
      { name: 'work@example.com', backend: 'claude', models: [] },
      { name: 'opencode', backend: 'opencode', models: [] },
    ];
    const rows = accountGroups({
      ...dev(profiles),
      disabledProfiles: ['opencode'],
    }).flatMap(g => g.rows);
    expect(rows.filter(r => r.switchedOff).map(r => r.profile?.name)).toEqual([
      'opencode',
    ]);
  });

  it('groups by detected CLI and keeps every account of a CLI as its own row', () => {
    const groups = accountGroups(dev([]));
    expect(groups.map(g => g.backend)).toEqual(['claude', 'opencode']);
    expect(groups[0].label).toBe('Claude Code CLI');
    // Two rows under ONE CLI — the case a single-account fixture cannot distinguish.
    expect(groups[0].rows.map(r => r.account.label)).toEqual([PERSONAL, WORK]);
    expect(groups[1].rows).toHaveLength(1);
    // Nothing is in use before the user has picked an account, and no row invents a profile.
    expect(groups[0].rows.every(r => !r.inUse && !r.profile)).toBe(true);
  });

  it('marks exactly the account whose profile is stored, and the one roles fall back to', () => {
    const stored: Profile[] = [
      {
        name: 'claude:work',
        backend: 'claude',
        configDir: '/Users/x/.claude-accounts/work',
        account: WORK,
        models: [],
      },
    ];
    const rows = accountGroups(dev(stored, 'claude:work'))[0].rows;
    expect(rows.map(r => r.inUse)).toEqual([false, true]);
    expect(rows.map(r => r.active)).toEqual([false, true]);
    expect(rows[1].adopted).toBe(false);
  });

  it('shows a profile from the tool-first era on the account it has always run as', () => {
    // A typed slot with no account on it, adopted by the host onto the current sign-in.
    const legacy: Profile[] = [
      {
        name: 'default',
        backend: 'claude',
        configDir: '',
        account: PERSONAL,
        models: [],
      },
    ];
    const rows = accountGroups(dev(legacy, 'default'))[0].rows;
    expect(rows[0].inUse).toBe(true);
    expect(rows[0].active).toBe(true);
    // Flagged as kept from an older setup, so the panel can say why its key is not an account id.
    expect(rows[0].adopted).toBe(true);
    expect(rows[0].profile?.name).toBe('default');
    // And it does not bleed onto the OTHER claude account.
    expect(rows[1].inUse).toBe(false);
  });

  it('has no group for a CLI this machine does not report', () => {
    const only = dev([]);
    only.accounts = ACCOUNTS.filter(a => a.backend === 'claude');
    expect(accountGroups(only).map(g => g.backend)).toEqual(['claude']);
  });
});

describe('useAccountIntent', () => {
  it('names a discovered account and carries nothing else', () => {
    expect(useAccountIntent(ACCOUNTS[1])).toEqual({
      type: 'useAccount',
      accountId: 'claude:work',
    });
  });
});

describe('profileLabel', () => {
  it('reads as the account, falling back to the stored key only when there is no account', () => {
    expect(
      profileLabel({
        name: 'claude:work',
        backend: 'claude',
        account: WORK,
        models: [],
      }),
    ).toBe(WORK);
    expect(
      profileLabel({ name: 'default', backend: 'claude', models: [] }),
    ).toBe('default');
  });
});
