/**
 * THE MCP HUB: the host's brokers (`tracker/mcp-broker.ts`), one per step of the `mcp` lane's chain,
 * and the router workers reach through `guide mcp`.
 *
 * - The lane's chain decides which accounts and models answer, in the user's order, exactly like
 *   every other lane. Brokers live as long as the host; a step dropped from the chain loses its.
 * - Each account's connected services are cached on disk, refreshed from every answer and by the
 *   board's reload button, so a worker's brief can name them before any broker has run.
 * - A request goes to the first step that is not held (out of tokens) and has the service asked
 *   for, the `personal` account's steps ahead of the chain order: its broker loads far fewer
 *   connector tools than work's (31K tokens against 243K, measured 2026-10-04). A cap met on the
 *   way is recorded like any lane's, and the next step is tried.
 * - The accounts see different workspaces. An answer saying the data is not in its workspace
 *   (`NOT_HERE`) is not handed over: the next account is asked. When none has it, the worker gets
 *   each account's reason.
 * - When nothing can answer, the reply says when the soonest account that has the service frees
 *   up, over every account and model, and hands the worker the `defer` call for that time: the
 *   task waits in the tracker, never in a sleeping worker. A signed-out account or a connector
 *   that needs signing in is the user's to fix: they are told, and the task defers on the
 *   condition `mcp:<service>`, which the host clears once an account can serve it again.
 */
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import {
  type AgentSession,
  Broker,
  type BrokerReply,
  type BrokerRequest,
  brokerPrompt,
  type BrokerSpec,
  NOT_HERE,
} from '../tracker/mcp-broker.ts';
import { backendOf } from './backends/index.ts';
import type { McpAccount } from '../shared/protocol.ts';
import { clockAt } from './session-limit.ts';

/** One usable step of the `mcp` chain: switched on, account enabled and signed in. */
export interface HubStep {
  profile: string;
  model: string;
  spec: BrokerSpec;
}

export interface HubDeps {
  /** The `mcp` chain's usable steps, in chain order. */
  steps: () => HubStep[];
  /** When the hold on this account+model ends, if it is out of tokens now. */
  heldUntil: (profile: string, model: string) => number | undefined;
  /** Read a failure for a cap; record it and return when it ends, or `undefined` if it is none. */
  noteLimit: (profile: string, model: string, text: string) => number | undefined;
  /** Where each account's services are cached. */
  cachePath: string;
  /** The brokers' working directory. */
  cwd: string;
  /** The account is known to be signed out (the host's own sign-in probe). */
  signedOut?: (profile: string) => boolean;
  /** A broker just answered as signed out: the host records it, so its probe sees the sign-in. */
  onSignedOut?: (profile: string) => void;
  /** Something only the user can fix blocks a request: each line is one action for them. */
  onNeedsUser?: (actions: string[]) => void;
  log?: (line: string) => void;
  /** Anything the board shows changed: a services list, a broker started or failed. */
  onChange?: () => void;
  session?: (spec: BrokerSpec) => AgentSession;
}

/** One account as the brief and the board show it. */
export type HubAccount = McpAccount;

type Cache = Record<string, { services: string[]; needsAuth?: string[]; about?: Record<string, string>; at: number }>;

/** What a refresh asks: the services, each with its purpose — the brief's one line per service. */
export const DESCRIBE_PROMPT =
  'Call no tool. Each MCP server you have, one line: <exact server name> — <purpose, max 12 ' +
  'words>. Nothing else.';

/** What `{"about":"<service>"}` asks: the detail the brief leaves out. */
export function aboutAsk(service: string): string {
  return (
    `Call no tool. Every tool of MCP server matching "${service}", one per line: ` +
    '<tool> — <what it does; key inputs>. Nothing else.'
  );
}

/** "Gmail — mail search and send" lines, kept for the services the agent really has. */
export function parseAbout(text: string, services: string[]): Record<string, string> {
  const out: Record<string, string> = {};
  for (const raw of text.split('\n')) {
    const m = /^[\s*`-]*(.+?)[`*]*\s+[—–-]+\s+(.+)$/.exec(raw.trim());
    if (!m) continue;
    const name = services.find(s => s.toLowerCase() === m[1].trim().toLowerCase());
    if (name) out[name] = m[2].trim();
  }
  return out;
}

/** A failure that says the account itself is signed out, in either CLI's words. */
const SIGNED_OUT = /not logged in|please run \/login|invalid api key|oauth token (?:has )?expired|authentication_error/i;

/** A step's broker is keyed by its whole spec too: switching a skill or plugin changes the spec, and
 *  the next request then starts a broker that has the new set. */
const stepKey = (s: HubStep) =>
  `${s.profile}\0${s.model}\0${JSON.stringify([s.spec.args, s.spec.env])}`;

/** The account asked first when it has the service. */
const PERSONAL = 'personal';

/** The broker's not-in-this-workspace line, anywhere in its answer; the reason after it. */
function notHere(text: string): string | undefined {
  const at = text.indexOf(NOT_HERE);
  return at < 0 ? undefined : text.slice(at + NOT_HERE.length).split('\n')[0].trim() || 'not found';
}

/** Case-insensitive, either way round: "jira" finds "claude.ai Atlassian Jira". */
function hasService(services: string[], wanted: string): boolean {
  const w = wanted.toLowerCase();
  return services.some(s => s.toLowerCase().includes(w));
}

export class McpHub {
  private readonly brokers = new Map<string, Broker>();
  /** Accounts whose last answer said they are signed out, until one answers again. */
  private readonly out = new Set<string>();
  /** Each account's refresh still running: a second refresh joins it instead of probing again. */
  private readonly refreshing = new Map<string, Promise<void>>();
  private cache: Cache;

  constructor(private readonly deps: HubDeps) {
    this.cache = this.readCache();
  }

  private readCache(): Cache {
    try {
      const parsed = JSON.parse(readFileSync(this.deps.cachePath, 'utf8')) as unknown;
      return parsed && typeof parsed === 'object' ? (parsed as Cache) : {};
    } catch {
      return {};
    }
  }

  private remember(profile: string, broker: Broker, described?: string): void {
    const services = broker.services();
    const needsAuth = broker.needsAuth();
    const prior = this.cache[profile];
    const wasOut = this.out.delete(profile);
    const about = { ...prior?.about, ...(described ? parseAbout(described, services) : {}) };
    this.cache[profile] = {
      services,
      ...(needsAuth.length > 0 ? { needsAuth } : {}),
      ...(Object.keys(about).length > 0 ? { about } : {}),
      at: Date.now(),
    };
    try {
      mkdirSync(dirname(this.deps.cachePath), { recursive: true });
      writeFileSync(this.deps.cachePath, JSON.stringify(this.cache, null, 2));
    } catch {
      /* the cache is advisory */
    }
    const same = (a: string[] | undefined, b: string[]) => (a ?? []).join('\0') === b.join('\0');
    const sameAbout = JSON.stringify(prior?.about ?? {}) === JSON.stringify(about);
    if (wasOut || !prior || !same(prior.services, services) || !same(prior.needsAuth, needsAuth) || !sameAbout) {
      this.deps.onChange?.();
    }
  }

  /** The chain's steps, with a broker for each and none for a step that left the chain. */
  private reconcile(): HubStep[] {
    const steps = this.deps.steps();
    const keep = new Set(steps.map(stepKey));
    for (const [key, broker] of this.brokers) {
      if (keep.has(key)) continue;
      broker.close();
      this.brokers.delete(key);
    }
    return steps;
  }

  private broker(step: HubStep): Broker {
    const key = stepKey(step);
    let broker = this.brokers.get(key);
    if (!broker) {
      const log = (line: string) => this.deps.log?.(`mcp ${step.profile} (${step.model}): ${line}`);
      const session =
        this.deps.session?.(step.spec) ??
        backendOf(step.spec.backend).brokerSession(step.spec, this.deps.cwd, log);
      broker = new Broker(session);
      this.brokers.set(key, broker);
    }
    return broker;
  }

  /** Every account on the chain, once, in chain order. It is held only when all its steps are,
   *  until the first of them frees up. */
  accounts(now = Date.now()): HubAccount[] {
    const holds = new Map<string, (number | undefined)[]>();
    for (const step of this.reconcile()) {
      const until = this.deps.heldUntil(step.profile, step.model);
      const list = holds.get(step.profile) ?? [];
      list.push(until !== undefined && until > now ? until : undefined);
      holds.set(step.profile, list);
    }
    return [...holds].map(([profile, list]) => {
      const heldUntil = list.every(u => u !== undefined) ? Math.min(...(list as number[])) : undefined;
      const needsAuth = this.cache[profile]?.needsAuth;
      const about = this.cache[profile]?.about;
      return {
        profile,
        services: this.cache[profile]?.services,
        ...(heldUntil !== undefined ? { heldUntil } : {}),
        ...(needsAuth?.length ? { needsAuth } : {}),
        ...(about ? { about } : {}),
        ...(this.isOut(profile) ? { signedOut: true } : {}),
      };
    });
  }

  private isOut(profile: string): boolean {
    return this.out.has(profile) || (this.deps.signedOut?.(profile) ?? false);
  }

  /** A failure read for the account being signed out; true when it was. */
  private noteSignedOut(profile: string, text: string): boolean {
    if (!SIGNED_OUT.test(text)) return false;
    if (!this.out.has(profile)) {
      this.out.add(profile);
      this.deps.onSignedOut?.(profile);
      this.deps.onChange?.();
    }
    return true;
  }

  /** The host's probe says the account is signed in again: stop calling it out without waiting
   *  for a broker to answer. True when it had been out. */
  signedIn(profile: string): boolean {
    if (!this.out.delete(profile)) return false;
    this.deps.onChange?.();
    return true;
  }

  /**
   * Can some account serve this service now, or once its tokens reset — nothing the user must do
   * first? The host asks it to release tasks deferred on `mcp:<service>`.
   */
  usable(service?: string): boolean {
    return this.reconcile().some(step => {
      if (this.isOut(step.profile)) return false;
      const known = this.cache[step.profile]?.services;
      return !service || !known || hasService(known, service);
    });
  }

  /**
   * Re-read every account's services and what each is for: one request per account, on its first
   * usable step. A broker that never ran asks twice — claude.ai connectors connect after the agent starts, so
   * its first turn names only the ones that were quick. An account whose refresh is still running
   * is not asked again: the call waits on that one.
   */
  async refresh(): Promise<void> {
    const steps = this.reconcile();
    const first = new Map<string, HubStep>();
    for (const step of steps) {
      if (first.has(step.profile) || this.deps.heldUntil(step.profile, step.model)) continue;
      first.set(step.profile, step);
    }
    await Promise.all(
      [...first.values()].map(step => {
        const running = this.refreshing.get(step.profile);
        if (running) return running;
        const done = this.refreshOne(step).finally(() => this.refreshing.delete(step.profile));
        this.refreshing.set(step.profile, done);
        return done;
      }),
    );
    this.deps.onChange?.();
  }

  private async refreshOne(step: HubStep): Promise<void> {
    const broker = this.broker(step);
    const ping = () => broker.ask(DESCRIBE_PROMPT);
    try {
      const cold = broker.asked === 0;
      let described = await ping();
      if (cold) described = await ping();
      this.remember(step.profile, broker, described);
    } catch (err) {
      const text = err instanceof Error ? err.message : String(err);
      if (!this.noteSignedOut(step.profile, text)) this.deps.noteLimit(step.profile, step.model, text);
      this.deps.log?.(`mcp ${step.profile}: list failed: ${text}`);
    }
  }

  /** What `{"list":true}` prints: every account, its services, and whether it is out. */
  listing(now = Date.now()): string {
    const accounts = this.accounts(now);
    if (accounts.length === 0) return 'No MCP accounts: the mcp lane has no usable step.';
    return accounts.map(a => accountLine(a, now)).join('\n');
  }

  async route(req: BrokerRequest, now = Date.now()): Promise<BrokerReply> {
    if (req.list) return { ok: true, text: this.listing(now) };
    if (req.about) req = { ...req, ask: aboutAsk(req.about), service: req.service ?? req.about };
    if (!req.ask?.trim()) return { ok: false, text: 'FAILED: nothing asked; send {"ask":"<what you need>"}' };
    const steps = this.reconcile();
    if (steps.length === 0) return { ok: false, text: 'FAILED: the mcp lane has no usable step.' };
    let candidates = req.via ? steps.filter(s => s.profile === req.via) : steps;
    if (candidates.length === 0) {
      return { ok: false, text: `FAILED: no mcp account "${req.via}".\n${this.listing(now)}` };
    }
    const needsUser = new Set<string>();
    if (req.service) {
      const wanted = req.service;
      // An account never listed may have it: it is tried rather than ruled out on no evidence.
      candidates = candidates.filter(s => {
        const known = this.cache[s.profile]?.services;
        if (!known || hasService(known, wanted)) return true;
        const unauthed = this.cache[s.profile]?.needsAuth?.filter(n => hasService([n], wanted));
        for (const name of unauthed ?? []) needsUser.add(reconnectAction(s.profile, name));
        return false;
      });
      if (candidates.length === 0 && needsUser.size === 0) {
        return { ok: false, text: `FAILED: no account has "${wanted}".\n${this.listing(now)}` };
      }
    }
    candidates = [
      ...candidates.filter(s => s.profile === PERSONAL),
      ...candidates.filter(s => s.profile !== PERSONAL),
    ];
    const held: { profile: string; until: number }[] = [];
    const failed: string[] = [];
    const missing = new Map<string, string>();
    for (const step of candidates) {
      // Another model on the same account sees the same workspace.
      if (missing.has(step.profile)) continue;
      if (this.isOut(step.profile)) {
        needsUser.add(signInAction(step.profile));
        continue;
      }
      const until = this.deps.heldUntil(step.profile, step.model);
      if (until !== undefined && until > now) {
        held.push({ profile: step.profile, until });
        continue;
      }
      const broker = this.broker(step);
      try {
        const text = await broker.ask(brokerPrompt(req));
        this.remember(step.profile, broker);
        const reason = notHere(text);
        if (reason !== undefined) {
          missing.set(step.profile, reason);
          continue;
        }
        return { ok: !/^FAILED:/.test(text.trim()), text: text.trim(), via: step.profile };
      } catch (err) {
        const text = err instanceof Error ? err.message : String(err);
        this.deps.log?.(`mcp ${step.profile} (${step.model}) failed: ${text}`);
        if (this.noteSignedOut(step.profile, text)) {
          needsUser.add(signInAction(step.profile));
          continue;
        }
        const capped = this.deps.noteLimit(step.profile, step.model, text);
        if (capped !== undefined) held.push({ profile: step.profile, until: capped });
        else failed.push(`${step.profile}: ${text}`);
      }
    }
    const actions = [...needsUser];
    if (actions.length > 0) this.deps.onNeedsUser?.(actions);
    const missingText = [...missing].map(([profile, reason]) => `${profile}: not found — ${reason}`);
    if (failed.length > 0) {
      const heldText = held.map(h => `${h.profile} until ${clockAt(h.until, now)} (out of tokens)`);
      return { ok: false, text: `FAILED: ${[...failed, ...missingText, ...heldText, ...actions].join('; ')}` };
    }
    // An account still to come back may have the data: the task waits for it.
    if (missing.size > 0 && held.length === 0 && actions.length === 0) {
      return { ok: false, text: `FAILED: ${missingText.join('; ')}`, via: [...missing.keys()].at(-1) };
    }
    return unavailable(req, held, actions, now);
  }

  close(): void {
    for (const broker of this.brokers.values()) broker.close();
    this.brokers.clear();
  }
}

/** "work: Atlassian, Gmail", with the hold or the missing list said. */
export function accountLine(a: HubAccount, now = Date.now()): string {
  const services =
    a.services === undefined ? 'not listed yet' : a.services.length > 0 ? a.services.join(', ') : 'none';
  const held = a.heldUntil !== undefined ? ` [out of tokens until ${clockAt(a.heldUntil, now)}]` : '';
  const out = a.signedOut ? ' [signed out]' : '';
  const reconnect = a.needsAuth?.length ? ` [needs sign-in: ${a.needsAuth.join(', ')}]` : '';
  return `${a.profile}: ${services}${held}${out}${reconnect}`;
}

/**
 * The services as a worker needs them, one "- " line each: what it is for, and whether it can be
 * asked now, is back at a time, or waits on the user. Which account holds which is the hub's to
 * route, so it is not said. The ones waiting on the user's sign-in share one short line, which
 * `signedInOnly` drops.
 */
export function servicesLine(accounts: HubAccount[], now = Date.now(), signedInOnly = false): string {
  const about = new Map<string, string>();
  for (const a of accounts) {
    for (const [name, text] of Object.entries(a.about ?? {})) if (!about.has(name)) about.set(name, text);
  }
  const state = new Map<string, number | 'now' | 'user'>();
  const soonest = (a: number | 'now' | 'user' | undefined, b: number | 'now' | 'user') => {
    if (a === 'now' || b === 'now') return 'now';
    if (typeof a === 'number' && typeof b === 'number') return Math.min(a, b);
    return typeof a === 'number' ? a : b;
  };
  for (const a of accounts) {
    const held = a.heldUntil !== undefined && a.heldUntil > now ? a.heldUntil : undefined;
    const at = a.signedOut ? 'user' : (held ?? 'now');
    for (const name of a.services ?? []) state.set(name, soonest(state.get(name), at));
    for (const name of a.needsAuth ?? []) state.set(name, soonest(state.get(name), 'user'));
  }
  const lines = [...state].filter(([, at]) => at !== 'user').map(([name, at]) => {
    const what = about.has(name) ? ` — ${about.get(name)}` : '';
    const when = typeof at === 'number' ? ` (back ${clockAt(at, now)})` : '';
    return `- ${name}${what}${when}`;
  });
  const waiting = [...state].filter(([, at]) => at === 'user').map(([name]) => name);
  if (!signedInOnly && waiting.length > 0) lines.push(`- waits for user sign-in: ${waiting.join(', ')}`);
  if (accounts.some(a => a.services === undefined)) lines.push('- more not listed yet');
  return lines.length > 0 ? lines.join('\n') : '- none connected';
}

export function signInAction(profile: string): string {
  return `sign in to account "${profile}"`;
}

export function reconnectAction(profile: string, service: string): string {
  return `connect "${service}" on account "${profile}"`;
}

/** The condition a task defers on while the user must act for this service. */
export function mcpCondition(service: string | undefined): string {
  return `mcp:${(service ?? '*').toLowerCase()}`;
}

/**
 * NOTHING COULD ANSWER — say until when, and hand over the `defer` call that waits for it. The
 * time is the soonest any account with the service frees up, over every account and model, so a
 * task waits no longer than the first of them.
 */
function unavailable(
  req: BrokerRequest,
  held: { profile: string; until: number }[],
  actions: string[],
  now: number,
): BrokerReply {
  const what = req.service ? `"${req.service}"` : 'MCP';
  const task = req.task ?? '<task id>';
  // Single-quoted in the shell line below, so a quote in the service name would end it.
  const reason = `needs ${req.service ?? 'MCP'}`.replace(/['"\\]/g, '');
  const next = '<redo this mcp ask; then what follows>';
  const parts: string[] = [];
  let defer: Record<string, string>;
  let retryAt: number | undefined;
  if (held.length > 0) {
    retryAt = Math.min(...held.map(h => h.until));
    const list = held.map(h => `${h.profile} until ${clockAt(h.until, now)}`).join(', ');
    parts.push(`${what} accounts out of tokens: ${list}; soonest back ${clockAt(retryAt, now)}.`);
    defer = { page: 'defer', task, until: new Date(retryAt).toISOString(), reason, next };
  } else {
    defer = { page: 'defer', task, on: mcpCondition(req.service), reason, next };
  }
  if (actions.length > 0) {
    parts.push(`Waits on user (told): ${actions.join('; ')}.`);
  }
  parts.push(
    `Task blocked without it → defer, return; never sleep or poll: guide step '${JSON.stringify(defer)}'`,
  );
  return {
    ok: false,
    text: `FAILED: ${parts.join(' ')}`,
    ...(retryAt !== undefined ? { retryAt } : {}),
    ...(actions.length > 0 ? { needsUser: actions } : {}),
  };
}
