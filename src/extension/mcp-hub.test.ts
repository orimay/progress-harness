import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import type { AgentSession, BrokerSpec } from '../tracker/mcp-broker.ts';
import { type HubStep, McpHub } from './mcp-hub.ts';

const LIMIT = "You've hit your limit";

interface Account {
  services: string[];
  answer?: (prompt: string) => string;
  started?: number;
}

/** A hub over fake accounts: each step's spec carries its account name in `cmd`. */
function hub(accounts: Record<string, Account>, order = Object.keys(accounts)) {
  const dir = mkdtempSync(join(tmpdir(), 'mcp-hub-'));
  const holds = new Map<string, number>();
  const asked: string[] = [];
  const steps: HubStep[] = order.map(profile => ({
    profile,
    model: 'm',
    spec: { backend: 'claude', model: 'm', cmd: profile, args: [], env: {} },
  }));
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
      close: () => undefined,
    };
  };
  const h = new McpHub({
    steps: () => steps,
    heldUntil: profile => holds.get(profile),
    noteLimit: (profile, _model, text) => {
      if (!text.includes(LIMIT)) return undefined;
      holds.set(profile, Date.now() + 3_600_000);
      return holds.get(profile);
    },
    cachePath: join(dir, 'services.json'),
    cwd: dir,
    session,
  });
  return { h, holds, asked, steps, cachePath: join(dir, 'services.json') };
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

  it('routes by service to the account that has it, once the lists are known', async () => {
    const { h, asked } = hub({ work: { services: ['claude.ai Atlassian'] }, home: { services: ['Notion'] } });
    await h.refresh();
    asked.length = 0;
    expect(await h.route({ ask: 'x', service: 'notion' })).toMatchObject({ ok: true, via: 'home' });
    expect(asked).toEqual(['home']);
  });

  it('says when only a held account has the service, and until when', async () => {
    const { h, holds } = hub({ work: { services: ['Jira'] }, home: { services: ['Notion'] } });
    await h.refresh();
    holds.set('work', Date.now() + 60_000);
    const reply = await h.route({ ask: 'x', service: 'jira' });
    expect(reply.ok).toBe(false);
    expect(reply.text).toMatch(/^FAILED: "jira" accounts out of tokens: work until \d/);
    expect(reply.text).toContain('blocked: needs');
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
