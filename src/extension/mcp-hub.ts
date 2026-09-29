/**
 * THE MCP HUB: the host's brokers (`tracker/mcp-broker.ts`), one per step of the `mcp` lane's chain,
 * and the router workers reach through `guide mcp`.
 *
 * - The lane's chain decides which accounts and models answer, in the user's order, exactly like
 *   every other lane. Brokers live as long as the host; a step dropped from the chain loses its.
 * - Each account's connected services are cached on disk, refreshed from every answer and by the
 *   board's reload button, so a worker's brief can name them before any broker has run.
 * - A request goes to the first step that is not held (out of tokens) and has the service asked
 *   for. A cap met on the way is recorded like any lane's, and the next step is tried. A service
 *   only held accounts have is answered with the reset time, so the worker can wait for it.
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
  ClaudeSession,
  OpencodeSession,
} from '../tracker/mcp-broker.ts';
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
  log?: (line: string) => void;
  /** Anything the board shows changed: a services list, a broker started or failed. */
  onChange?: () => void;
  session?: (spec: BrokerSpec) => AgentSession;
}

/** One account as the brief and the board show it. */
export type HubAccount = McpAccount;

type Cache = Record<string, { services: string[]; at: number }>;

const stepKey = (s: { profile: string; model: string }) => `${s.profile}\0${s.model}`;

/** Case-insensitive, either way round: "jira" finds "claude.ai Atlassian Jira". */
function hasService(services: string[], wanted: string): boolean {
  const w = wanted.toLowerCase();
  return services.some(s => s.toLowerCase().includes(w));
}

export class McpHub {
  private readonly brokers = new Map<string, Broker>();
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

  private remember(profile: string, services: string[]): void {
    const prior = this.cache[profile]?.services;
    this.cache[profile] = { services, at: Date.now() };
    try {
      mkdirSync(dirname(this.deps.cachePath), { recursive: true });
      writeFileSync(this.deps.cachePath, JSON.stringify(this.cache, null, 2));
    } catch {
      /* the cache is advisory */
    }
    if (prior?.join('\0') !== services.join('\0')) this.deps.onChange?.();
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
        (step.spec.backend === 'opencode'
          ? new OpencodeSession(step.spec, this.deps.cwd, undefined, log)
          : new ClaudeSession(step.spec, this.deps.cwd, undefined, log));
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
      return {
        profile,
        services: this.cache[profile]?.services,
        ...(heldUntil !== undefined ? { heldUntil } : {}),
      };
    });
  }

  /**
   * Re-read every account's services: one trivial request per account, on its first usable step.
   * A broker that never ran asks twice — claude.ai connectors connect after the agent starts, so
   * its first turn names only the ones that were quick.
   */
  async refresh(): Promise<void> {
    const steps = this.reconcile();
    const first = new Map<string, HubStep>();
    for (const step of steps) {
      if (first.has(step.profile) || this.deps.heldUntil(step.profile, step.model)) continue;
      first.set(step.profile, step);
    }
    await Promise.all(
      [...first.values()].map(async step => {
        const broker = this.broker(step);
        const ping = () => broker.ask('Reply with just: ok');
        try {
          const cold = broker.asked === 0;
          await ping();
          if (cold) await ping();
          this.remember(step.profile, broker.services());
        } catch (err) {
          const text = err instanceof Error ? err.message : String(err);
          this.deps.noteLimit(step.profile, step.model, text);
          this.deps.log?.(`mcp ${step.profile}: list failed: ${text}`);
        }
      }),
    );
    this.deps.onChange?.();
  }

  /** What `{"list":true}` prints: every account, its services, and whether it is out. */
  listing(now = Date.now()): string {
    const accounts = this.accounts(now);
    if (accounts.length === 0) return 'No MCP accounts: the mcp lane has no usable step.';
    return accounts.map(a => accountLine(a, now)).join('\n');
  }

  async route(req: BrokerRequest, now = Date.now()): Promise<BrokerReply> {
    if (req.list) return { ok: true, text: this.listing(now) };
    if (!req.ask?.trim()) return { ok: false, text: 'FAILED: nothing asked; send {"ask":"<what you need>"}' };
    const steps = this.reconcile();
    if (steps.length === 0) return { ok: false, text: 'FAILED: the mcp lane has no usable step.' };
    let candidates = req.via ? steps.filter(s => s.profile === req.via) : steps;
    if (candidates.length === 0) {
      return { ok: false, text: `FAILED: no mcp account "${req.via}".\n${this.listing(now)}` };
    }
    if (req.service) {
      const wanted = req.service;
      // An account never listed may have it: it is tried rather than ruled out on no evidence.
      candidates = candidates.filter(s => {
        const known = this.cache[s.profile]?.services;
        return !known || hasService(known, wanted);
      });
      if (candidates.length === 0) {
        return { ok: false, text: `FAILED: no account has "${wanted}".\n${this.listing(now)}` };
      }
    }
    const held: string[] = [];
    const failed: string[] = [];
    for (const step of candidates) {
      const until = this.deps.heldUntil(step.profile, step.model);
      if (until !== undefined && until > now) {
        held.push(`${step.profile} until ${clockAt(until, now)}`);
        continue;
      }
      const broker = this.broker(step);
      try {
        const text = await broker.ask(brokerPrompt(req));
        this.remember(step.profile, broker.services());
        return { ok: !/^FAILED:/.test(text.trim()), text: text.trim(), via: step.profile };
      } catch (err) {
        const text = err instanceof Error ? err.message : String(err);
        const capped = this.deps.noteLimit(step.profile, step.model, text);
        if (capped !== undefined) held.push(`${step.profile} until ${clockAt(capped, now)}`);
        else failed.push(`${step.profile}: ${text}`);
        this.deps.log?.(`mcp ${step.profile} (${step.model}) failed: ${text}`);
      }
    }
    const what = req.service ? `"${req.service}"` : 'MCP';
    if (held.length > 0 && failed.length === 0) {
      return {
        ok: false,
        text:
          `FAILED: ${what} accounts out of tokens: ${held.join(', ')}. ` +
          'If the task cannot go on without it, log progress "blocked: needs <service> until <time>" and return.',
      };
    }
    return { ok: false, text: `FAILED: ${[...failed, ...held.map(h => `${h} (out of tokens)`)].join('; ')}` };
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
  return `${a.profile}: ${services}${held}`;
}
