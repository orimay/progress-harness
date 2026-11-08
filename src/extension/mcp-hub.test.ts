import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { type AgentSession, type BrokerSpec, NOT_HERE } from '../tracker/mcp-broker.ts';
import { DESCRIBE_PROMPT, type HubStep, McpHub } from './mcp-hub.ts';

const LIMIT = "You've hit your limit";

interface Account {
  services: string[];
  needsAuth?: string[];
  answer?: (prompt: string) => string;
  started?: number;
}

/** A hub over fake accounts: each step's spec carries its account name in `cmd`. */
function hub(accounts: Record<string, Account>, order = Object.keys(accounts), models = ['m']) {
  const dir = mkdtempSync(join(tmpdir(), 'mcp-hub-'));
  const holds = new Map<string, number>();
  const asked: string[] = [];
  const told: string[][] = [];
  const changes = { n: 0 };
  const steps: HubStep[] = order.flatMap(profile =>
    models.map(model => ({
      profile,
      model,
      spec: { backend: 'claude' as const, model, cmd: profile, args: [], env: {} },
    })),
  );
  const session = (spec: BrokerSpec): AgentSession => {
    const account = accounts[spec.cmd];
    account.started = (account.started ?? 0) + 1;
    return {
      ask: async prompt => {
        asked.push(spec.cmd);
        const out = account.answer?.(prompt) ?? `answer from ${spec.cmd}`;
        if (out.startsWith('throw:')) throw new Error(out.slice(6));
        return out;
      },
      services: () => account.services,
      needsAuth: () => account.needsAuth ?? [],
      close: () => undefined,
    };
  };
  const h = new McpHub({
    steps: () => steps,
    heldUntil: (profile, model) => holds.get(`${profile}/${model}`) ?? holds.get(profile),
    noteLimit: (profile, _model, text) => {
      if (!text.includes(LIMIT)) return undefined;
      holds.set(profile, Date.now() + 3_600_000);
      return holds.get(profile);
    },
    onNeedsUser: actions => told.push(actions),
    onChange: () => changes.n++,
    cachePath: join(dir, 'services.json'),
    cwd: dir,
    session,
  });
  return { h, holds, asked, steps, told, changes, cachePath: join(dir, 'services.json') };
}

describe('MCP hub routing', () => {
  it('asks the first account in chain order', async () => {
    const { h, asked } = hub({ work: { services: ['Jira'] }, home: { services: ['Jira'] } });
    expect(await h.route({ ask: 'x' })).toMatchObject({ ok: true, text: 'answer from work', via: 'work' });
    expect(asked).toEqual(['work']);
  });

  it('skips an account out of tokens and says which answered', async () => {
    const { h, holds } = hub({ work: { services: ['Jira'] }, home: { services: ['Jira'] } });
    holds.set('work', Date.now() + 60_000);
    expect(await h.route({ ask: 'x' })).toMatchObject({ ok: true, via: 'home' });
  });

  it('records a cap met mid-request and falls through to the next account', async () => {
    const { h, holds } = hub({
      work: { services: ['Jira'], answer: () => `throw:${LIMIT} · resets 3pm` },
      home: { services: ['Jira'] },
    });
    expect(await h.route({ ask: 'x' })).toMatchObject({ ok: true, via: 'home' });
    expect(holds.has('work')).toBe(true);
  });

  it('asks personal first when it has the service, whatever the chain order', async () => {
    const { h, asked } = hub({ work: { services: ['Slack'] }, personal: { services: ['Slack'] } }, ['work', 'personal']);
    await h.refresh();
    asked.length = 0;
    expect(await h.route({ ask: 'x', service: 'slack' })).toMatchObject({ ok: true, via: 'personal' });
    expect(asked).toEqual(['personal']);
  });

  it('keeps chain order when personal lacks the service', async () => {
    const { h, asked } = hub({ work: { services: ['Jira'] }, personal: { services: ['Slack'] } }, ['work', 'personal']);
    await h.refresh();
    asked.length = 0;
    expect(await h.route({ ask: 'x', service: 'jira' })).toMatchObject({ ok: true, via: 'work' });
    expect(asked).toEqual(['work']);
  });

  it('asks the next account when personal says the data is not in its workspace', async () => {
    const { h, asked } = hub(
      {
        work: { services: ['Slack'], answer: () => 'messages from #eng' },
        personal: { services: ['Slack'], answer: () => `${NOT_HERE} channel #eng` },
      },
      ['work', 'personal'],
      ['big', 'small'],
    );
    expect(await h.route({ ask: 'x' })).toEqual({ ok: true, text: 'messages from #eng', via: 'work' });
    expect(asked).toEqual(['personal', 'work']);
  });

  it('hands over every reason, never the marker, when no account has the data', async () => {
    const { h } = hub(
      {
        work: { services: ['Slack'], answer: () => `${NOT_HERE} channel #x` },
        personal: { services: ['Slack'], answer: () => `${NOT_HERE} no channel #x` },
      },
      ['work', 'personal'],
    );
    const reply = await h.route({ ask: 'x' });
    expect(reply).toMatchObject({ ok: false, via: 'work' });
    expect(reply.text).toBe('FAILED: personal: not found — no channel #x; work: not found — channel #x');
    expect(reply.text).not.toContain(NOT_HERE);
  });

  it('defers on a held account when personal did not have the data', async () => {
    const { h, holds } = hub(
      { work: { services: ['Slack'] }, personal: { services: ['Slack'], answer: () => `${NOT_HERE} #eng` } },
      ['work', 'personal'],
    );
    holds.set('work', Date.now() + 60_000);
    const reply = await h.route({ ask: 'x', task: 't' });
    expect(reply.ok).toBe(false);
    expect(reply.text).toContain('"page":"defer"');
  });

  it('routes by service to the account that has it, once the lists are known', async () => {
    const { h, asked } = hub({ work: { services: ['claude.ai Atlassian'] }, home: { services: ['Notion'] } });
    await h.refresh();
    asked.length = 0;
    expect(await h.route({ ask: 'x', service: 'notion' })).toMatchObject({ ok: true, via: 'home' });
    expect(asked).toEqual(['home']);
  });

  afterEach(() => vi.useRealTimers());

  it.each([
    ['now', undefined],
    ['23:00Z', new Date('2026-11-08T23:00:00Z')],
    ['just before local midnight', new Date(2026, 10, 8, 23, 59, 30)],
    ['local midnight', new Date(2026, 10, 9, 0, 0, 0)],
  ])('says when only a held account has the service, and hands over the defer call (clock: %s)', async (_, at) => {
    if (at) vi.useFakeTimers({ toFake: ['Date'], now: at });
    const { h, holds } = hub({ work: { services: ['Jira'] }, home: { services: ['Notion'] } });
    await h.refresh();
    const until = Date.now() + 60_000;
    holds.set('work', until);
    const reply = await h.route({ ask: 'x', service: 'jira', task: 'abc123' });
    expect(reply).toMatchObject({ ok: false, retryAt: until });
    expect(reply.text).toMatch(/^FAILED: "jira" accounts out of tokens: work until (\w{3} )?\d{2}:\d{2}\b/);
    expect(reply.text).toContain(
      `guide step '{"page":"defer","task":"abc123","until":"${new Date(until).toISOString()}","reason":"needs jira","next":"<redo this mcp ask; then what follows>"}'`,
    );
    expect(reply.text).toContain('never sleep');
  });

  it('defers until the soonest account or model that has the service is back', async () => {
    const { h, holds } = hub(
      { work: { services: ['Jira'] }, home: { services: ['Jira'] } },
      ['work', 'home'],
      ['big', 'small'],
    );
    await h.refresh();
    const now = Date.now();
    holds.set('work/big', now + 90_000);
    holds.set('work/small', now + 50_000);
    holds.set('home/big', now + 30_000);
    holds.set('home/small', now + 70_000);
    expect((await h.route({ ask: 'x', service: 'jira' })).retryAt).toBe(now + 30_000);
  });

  it('parks on the user when every account with the service is signed out, and tells them', async () => {
    const { h, told } = hub({
      work: { services: ['Jira'], answer: () => 'throw:Not logged in · Please run /login' },
    });
    const reply = await h.route({ ask: 'x', service: 'jira', task: 't1' });
    expect(reply).toMatchObject({ ok: false, needsUser: ['sign in to account "work"'] });
    expect(reply.text).toContain('"on":"mcp:jira"');
    expect(told).toEqual([['sign in to account "work"']]);
    expect(h.accounts()[0]).toMatchObject({ signedOut: true });
    expect(h.usable('jira')).toBe(false);
  });

  it('comes back from signed out once the account answers again', async () => {
    let out = true;
    const { h } = hub({
      work: { services: ['Jira'], answer: () => (out ? 'throw:Not logged in' : 'ok') },
    });
    await h.route({ ask: 'x' });
    expect(h.usable()).toBe(false);
    out = false;
    await h.refresh();
    expect(h.usable('jira')).toBe(true);
    expect(h.accounts()[0].signedOut).toBeUndefined();
  });

  it('drops signed out the moment the host says the account signed in, no broker answer needed', async () => {
    const { h, changes } = hub({ work: { services: ['Jira'], answer: () => 'throw:Not logged in' } });
    await h.route({ ask: 'x' });
    expect(h.accounts()[0].signedOut).toBe(true);
    changes.n = 0;
    expect(h.signedIn('work')).toBe(true);
    expect(h.accounts()[0].signedOut).toBeUndefined();
    expect(h.usable('jira')).toBe(true);
    expect(changes.n).toBe(1);
  });

  it('a sign-in for an account that was never out changes nothing', () => {
    const { h, changes } = hub({ work: { services: ['Jira'] } });
    expect(h.signedIn('work')).toBe(false);
    expect(h.signedIn('nobody')).toBe(false);
    expect(h.accounts()[0].signedOut).toBeUndefined();
    expect(changes.n).toBe(0);
  });

  it('asks the user to connect a service an account sees but cannot use', async () => {
    const { h, told } = hub({ work: { services: ['Gmail'], needsAuth: ['claude.ai Atlassian'] } });
    await h.refresh();
    const reply = await h.route({ ask: 'x', service: 'atlassian' });
    expect(reply.needsUser).toEqual(['connect "claude.ai Atlassian" on account "work"']);
    expect(told).toHaveLength(1);
    expect(h.accounts()[0].needsAuth).toEqual(['claude.ai Atlassian']);
  });

  it('says no account has a service, and lists what they do have', async () => {
    const { h } = hub({ work: { services: ['Jira'] } });
    await h.refresh();
    const reply = await h.route({ ask: 'x', service: 'gmail' });
    expect(reply).toMatchObject({ ok: false });
    expect(reply.text).toContain('no account has "gmail"');
    expect(reply.text).toContain('work: Jira');
  });

  it('honours via', async () => {
    const { h } = hub({ work: { services: [] }, home: { services: [] } });
    expect(await h.route({ ask: 'x', via: 'home' })).toMatchObject({ via: 'home' });
    expect((await h.route({ ask: 'x', via: 'nope' })).text).toContain('no mcp account "nope"');
  });

  it('passes an agent FAILED answer through as a failure', async () => {
    const { h } = hub({ work: { services: [], answer: () => 'FAILED: no tool for this; have Jira' } });
    expect(await h.route({ ask: 'x' })).toMatchObject({ ok: false, text: 'FAILED: no tool for this; have Jira' });
  });

  it('fails plainly with no mcp lane', async () => {
    const { h } = hub({}, []);
    expect(await h.route({ ask: 'x' })).toMatchObject({ ok: false });
    expect(h.listing()).toContain('no usable step');
  });
});

describe('MCP hub services', () => {
  it('lists every account on refresh, twice for a cold broker, and caches it on disk', async () => {
    const { h, asked, cachePath } = hub({ work: { services: ['Jira'] }, home: { services: [] } });
    expect(h.accounts().map(a => a.services)).toEqual([undefined, undefined]);
    await h.refresh();
    expect(asked.sort()).toEqual(['home', 'home', 'work', 'work']);
    expect(h.accounts()).toEqual([
      { profile: 'work', services: ['Jira'] },
      { profile: 'home', services: [] },
    ]);
    expect(JSON.parse(readFileSync(cachePath, 'utf8')).work.services).toEqual(['Jira']);
    asked.length = 0;
    await h.refresh();
    expect(asked.sort()).toEqual(['home', 'work']);
  });

  it('merges refreshes that overlap: one probe per account', async () => {
    const { h, asked } = hub({ work: { services: ['Jira'] }, home: { services: [] } });
    await h.refresh();
    asked.length = 0;
    await Promise.all([h.refresh(), h.refresh(), h.refresh()]);
    expect(asked.sort()).toEqual(['home', 'work']);
    await h.refresh();
    expect(asked.sort()).toEqual(['home', 'home', 'work', 'work']);
  });

  it('learns what each service is for on refresh, and keeps it', async () => {
    const answer = (p: string) =>
      p === DESCRIBE_PROMPT ? '- `Jira` — tickets: read and update\nNotion — not this account' : 'x';
    const { h } = hub({ work: { services: ['Jira'], answer } });
    await h.refresh();
    expect(h.accounts()[0].about).toEqual({ Jira: 'tickets: read and update' });
    await h.route({ ask: 'y' });
    expect(h.accounts()[0].about).toEqual({ Jira: 'tickets: read and update' });
  });

  it('answers about with one service\'s tools, from an account that has it', async () => {
    const { h, asked } = hub({
      work: { services: ['Notion'] },
      home: { services: ['Jira'], answer: p => (p.includes('matching "jira"') ? 'get_issue — one ticket' : 'x') },
    });
    await h.refresh();
    asked.length = 0;
    expect(await h.route({ about: 'jira' })).toMatchObject({ ok: true, text: 'get_issue — one ticket', via: 'home' });
    expect(asked).toEqual(['home']);
  });

  it('shows an account held when all its steps are', async () => {
    const { h, holds } = hub({ work: { services: [] } });
    const until = Date.now() + 60_000;
    holds.set('work', until);
    expect(h.accounts()).toEqual([{ profile: 'work', services: undefined, heldUntil: until }]);
    expect(h.listing()).toContain('[out of tokens until');
  });

  it('keeps the brokers for the life of the hub: no restart between requests', async () => {
    const accounts = { work: { services: [] } as Account };
    const { h } = hub(accounts);
    await h.route({ ask: 'a' });
    await h.route({ ask: 'b' });
    expect(accounts.work.started).toBe(1);
  });

  it('closes a broker whose step left the chain', async () => {
    const accounts = { work: { services: [] } as Account, home: { services: [] } as Account };
    const { h, steps } = hub(accounts);
    await h.route({ ask: 'a' });
    steps.shift();
    await h.route({ ask: 'b' });
    steps.unshift({ profile: 'work', model: 'm', spec: { backend: 'claude', model: 'm', cmd: 'work', args: [], env: {} } });
    await h.route({ ask: 'c' });
    expect(accounts.work.started).toBe(2);
  });
});
