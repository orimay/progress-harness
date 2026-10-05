/**
 * MCP BROKERS: long-lived agents that hold MCP servers (claude.ai connectors, settings servers,
 * opencode's configured ones) and answer other agents' requests.
 *
 * Workers run with NO MCP servers (`NO_MCP_ARGS`, `extension/plugins.ts`): the tool schemas alone
 * put ~180-240K tokens into a run's second turn. A worker that needs an external service asks
 * instead — `guide mcp '{"ask":"..."}'` — and gets back the answer, never the schemas.
 *
 * - The EXTENSION HOST owns the brokers (`extension/mcp-hub.ts`): one per step of the `mcp` lane's
 *   chain, living as long as the host, and routes each request down that chain. Workers reach it
 *   on the unix socket named in `GUIDE_MCP_SOCKET`.
 * - ONE REQUEST AT A TIME per broker, each in a FRESH CONTEXT. claude: `/clear` in the same process,
 *   checked by the session id changing — the system prompt and tool list stay byte-identical across
 *   clears, so every request after the first reads its prefix from cache. opencode: a new session
 *   per request on `opencode serve`, deleted after.
 * - A crashed or wedged agent is restarted on the next request; a failed `/clear` restarts it too.
 * - READ-ONLY unless the request says `"write":true`. The rule rides in the request, not in the
 *   system prompt: an appended system prompt would break the byte-stable prefix.
 */
import { spawn, type ChildProcess } from '../shared/low-priority.ts';
import { rmSync } from 'node:fs';
import { connect, createServer, type Socket } from 'node:net';

/** How the host starts one broker: the account and model of one `mcp` chain step. */
export interface BrokerSpec {
  /** The `AgentBackend.id` that made this spec and runs its session. */
  backend: string;
  model: string;
  cmd: string;
  args: string[];
  env: Record<string, string>;
}

/** The host's socket, handed to every worker. */
export const MCP_SOCKET_ENV = 'GUIDE_MCP_SOCKET';

/** A request no event arrives for in this long is abandoned and its agent restarted. Silence, not
 *  duration: a long lookup that keeps streaming is left alone. */
export const BROKER_QUIET_MS = 300_000;

/** Env a broker must never inherit from the host: the no-connectors switch, a worker's account, and
 *  a worker's own run files. */
const WORKER_ONLY_ENV = [
  'ENABLE_CLAUDEAI_MCP_SERVERS',
  'CLAUDE_CONFIG_DIR',
  'GUIDE_STEP_LOG',
  'GUIDE_CONTEXT_FILE',
  'GUIDE_CONTEXT_HOOK',
  'HARNESS_WORKER',
  MCP_SOCKET_ENV,
];

export interface BrokerRequest {
  ask?: string;
  write?: boolean;
  /** Only accounts whose connected services match this name. */
  service?: string;
  /** Only this account (profile name). */
  via?: string;
  list?: boolean;
  /** One service's tools, each with what it does. */
  about?: string;
  /** The task the answer is logged on. */
  task?: string;
}

export interface BrokerReply {
  ok: boolean;
  text: string;
  /** The account that answered. */
  via?: string;
  /** Nothing could answer now; the soonest time an account that has it frees up. */
  retryAt?: number;
  /** Nothing could answer until the user acts; what they must do. */
  needsUser?: string[];
}

/** The line a broker answers when the asked data lives in another account's workspace; the hub
 *  then asks the next account that has the service. */
export const NOT_HERE = 'NOT IN THIS WORKSPACE:';

/** What the broker agent reads before every request. */
export function brokerPrompt(req: BrokerRequest): string {
  const mode = req.write
    ? 'WRITE ALLOWED: make exactly the change asked, nothing beyond it.'
    : 'READ ONLY: call no tool that creates, changes, sends, posts or deletes anything. ' +
      'A request that needs a change gets: FAILED: needs "write":true.';
  return [
    "You answer another agent's request with your MCP tools. It sees only your reply.",
    mode,
    'Reply with the result only: the data asked for (values, ids, links), or what you changed. ' +
      'No preamble, no method, no offers, no recap. Person may read it: plain words, markdown ' +
      '("- " lists, `code` for ids and paths), no wall of text.',
    'Cannot do it: one line, FAILED: <reason>. No fitting tool: FAILED: no tool for this; have <your services>.',
    `Asked thing (channel, ticket, thread, mail, page) not found in your account: one line, ${NOT_HERE} <what is missing>.`,
    '',
    'REQUEST:',
    req.ask ?? '',
  ].join('\n');
}

/** One agent session a broker drives. */
export interface AgentSession {
  ask(prompt: string): Promise<string>;
  services(): string[];
  /** Services the agent sees but cannot use until the user signs them in. */
  needsAuth?(): string[];
  close(): void;
}

function brokerEnv(spec: BrokerSpec): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env };
  for (const name of WORKER_ONLY_ENV) delete env[name];
  return { ...env, ...spec.env };
}

/** claude in stream-json mode: one process, `/clear` between requests. */
export class ClaudeSession implements AgentSession {
  private child: ChildProcess | undefined;
  private buffer = '';
  private sessionId = '';
  private connected: string[] = [];
  private unauthed: string[] = [];
  private waiter: ((event: Record<string, unknown>) => void) | undefined;
  private dead: Error | undefined;

  private readonly spec: BrokerSpec;
  private readonly cwd: string;
  private readonly quietMs: number;
  private readonly log: (line: string) => void;

  constructor(spec: BrokerSpec, cwd: string, quietMs = BROKER_QUIET_MS, log: (line: string) => void = () => {}) {
    this.spec = spec;
    this.cwd = cwd;
    this.quietMs = quietMs;
    this.log = log;
  }

  services(): string[] {
    return this.connected;
  }

  needsAuth(): string[] {
    return this.unauthed;
  }

  private start(): void {
    this.dead = undefined;
    this.buffer = '';
    this.sessionId = '';
    const child = spawn(this.spec.cmd, this.spec.args, {
      cwd: this.cwd,
      env: brokerEnv(this.spec),
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    this.child = child;
    child.stdout?.on('data', (d: Buffer) => {
      this.buffer += d.toString();
      let at: number;
      while ((at = this.buffer.indexOf('\n')) !== -1) {
        const line = this.buffer.slice(0, at).trim();
        this.buffer = this.buffer.slice(at + 1);
        if (line) this.onLine(line);
      }
    });
    // Read, not merely piped: an unread pipe fills and blocks the child on its next write.
    child.stderr?.on('data', (d: Buffer) => this.log(`stderr: ${d.toString().trim()}`));
    const died = (err: Error) => {
      if (this.child !== child) return;
      this.child = undefined;
      this.dead = err;
      this.waiter?.({ type: 'exit' });
    };
    child.on('error', died);
    child.on('close', code => died(new Error(`the broker agent exited (${String(code)})`)));
  }

  private onLine(line: string): void {
    let event: Record<string, unknown>;
    try {
      event = JSON.parse(line) as Record<string, unknown>;
    } catch {
      return;
    }
    if (event.type === 'system' && event.subtype === 'init') {
      const servers = (event.mcp_servers ?? []) as { name: string; status: string }[];
      this.connected = servers.filter(s => s.status === 'connected').map(s => s.name);
      this.unauthed = servers.filter(s => s.status === 'needs-auth').map(s => s.name);
    }
    this.waiter?.(event);
  }

  /** Send one user turn and resolve with its `result` event. */
  private turn(content: string): Promise<Record<string, unknown>> {
    return new Promise((resolve, reject) => {
      let quiet: ReturnType<typeof setTimeout>;
      const done = (fn: () => void) => {
        clearTimeout(quiet);
        this.waiter = undefined;
        fn();
      };
      const heard = () => {
        clearTimeout(quiet);
        quiet = setTimeout(
          () => done(() => reject(new Error(`no word from the broker agent for ${this.quietMs / 1000}s`))),
          this.quietMs,
        );
      };
      this.waiter = event => {
        heard();
        if (event.type === 'exit') done(() => reject(this.dead ?? new Error('the broker agent exited')));
        else if (event.type === 'result') done(() => resolve(event));
      };
      heard();
      this.child?.stdin?.write(
        `${JSON.stringify({ type: 'user', message: { role: 'user', content } })}\n`,
      );
    });
  }

  async ask(prompt: string): Promise<string> {
    if (!this.child) this.start();
    try {
      // A fresh context for every request, and proof of it: `/clear` answers with a new session id.
      // The first request of a process already has one.
      if (this.sessionId) {
        const before = this.sessionId;
        const cleared = await this.turn('/clear');
        if (cleared.session_id === before) throw new Error('/clear left the session as it was');
      }
      const result = await this.turn(prompt);
      this.sessionId = String(result.session_id ?? '');
      const usage = (result.usage ?? {}) as Record<string, number>;
      this.log(
        `cache read ${usage.cache_read_input_tokens ?? 0}, created ${usage.cache_creation_input_tokens ?? 0}`,
      );
      const text = typeof result.result === 'string' ? result.result : '';
      if (result.is_error) throw new Error(text || 'the broker agent failed the request');
      return text;
    } catch (err) {
      // Whatever failed — exit, silence, a failed clear, an auth error — the next request starts
      // from a new process rather than from a state nobody can vouch for.
      this.close();
      throw err;
    }
  }

  close(): void {
    const child = this.child;
    this.child = undefined;
    child?.kill('SIGTERM');
  }
}

/** opencode: `opencode serve`, one fresh session per request over its HTTP API. */
export class OpencodeSession implements AgentSession {
  private child: ChildProcess | undefined;
  private base: Promise<string> | undefined;
  private connected: string[] = [];
  private unauthed: string[] = [];

  private readonly spec: BrokerSpec;
  private readonly cwd: string;
  private readonly quietMs: number;
  private readonly log: (line: string) => void;

  constructor(spec: BrokerSpec, cwd: string, quietMs = BROKER_QUIET_MS, log: (line: string) => void = () => {}) {
    this.spec = spec;
    this.cwd = cwd;
    this.quietMs = quietMs;
    this.log = log;
  }

  services(): string[] {
    return this.connected;
  }

  needsAuth(): string[] {
    return this.unauthed;
  }

  private start(): Promise<string> {
    const child = spawn(this.spec.cmd, this.spec.args, {
      cwd: this.cwd,
      env: brokerEnv(this.spec),
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    this.child = child;
    return new Promise((resolve, reject) => {
      let out = '';
      const timer = setTimeout(() => reject(new Error('opencode serve never said where it listens')), 60_000);
      child.stdout?.on('data', (d: Buffer) => {
        out += d.toString();
        const url = /listening on (http:\/\/\S+)/.exec(out)?.[1];
        if (url) {
          clearTimeout(timer);
          resolve(url);
        }
      });
      child.stderr?.on('data', (d: Buffer) => this.log(`stderr: ${d.toString().trim()}`));
      child.on('close', code => {
        clearTimeout(timer);
        if (this.child === child) this.close();
        reject(new Error(`opencode serve exited (${String(code)})`));
      });
    });
  }

  private async call(base: string, path: string, method: string, body?: unknown): Promise<unknown> {
    const response = await fetch(`${base}${path}`, {
      method,
      headers: { 'content-type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(this.quietMs),
    });
    if (!response.ok) throw new Error(`${method} ${path}: ${response.status} ${await response.text()}`);
    const text = await response.text();
    return text ? (JSON.parse(text) as unknown) : undefined;
  }

  async ask(prompt: string): Promise<string> {
    this.base ??= this.start();
    try {
      const base = await this.base;
      const status = (await this.call(base, '/mcp', 'GET')) as Record<string, { status?: string }>;
      this.connected = Object.entries(status ?? {})
        .filter(([, s]) => s.status === 'connected')
        .map(([name]) => name);
      this.unauthed = Object.entries(status ?? {})
        .filter(([, s]) => s.status?.startsWith('needs_') ?? false)
        .map(([name]) => name);
      const session = (await this.call(base, '/session', 'POST', {})) as { id: string };
      try {
        const slash = this.spec.model.indexOf('/');
        const reply = (await this.call(base, `/session/${session.id}/message`, 'POST', {
          parts: [{ type: 'text', text: prompt }],
          model: { providerID: this.spec.model.slice(0, slash), modelID: this.spec.model.slice(slash + 1) },
        })) as { info?: { error?: unknown }; parts?: { type: string; text?: string }[] };
        if (reply.info?.error) throw new Error(JSON.stringify(reply.info.error));
        return (reply.parts ?? [])
          .filter(p => p.type === 'text')
          .map(p => p.text ?? '')
          .join('\n')
          .trim();
      } finally {
        await this.call(base, `/session/${session.id}`, 'DELETE').catch(() => undefined);
      }
    } catch (err) {
      this.close();
      throw err;
    }
  }

  close(): void {
    const child = this.child;
    this.child = undefined;
    this.base = undefined;
    child?.kill('SIGTERM');
  }
}

/** One broker: an agent session asked one request at a time, in arrival order. */
export class Broker {
  private queue: Promise<unknown> = Promise.resolve();
  /** Requests it has answered or failed — 0 is a broker whose agent has never run. */
  asked = 0;

  readonly session: AgentSession;

  constructor(session: AgentSession) {
    this.session = session;
  }

  ask(prompt: string): Promise<string> {
    const turn = this.queue.then(() => this.session.ask(prompt));
    this.queue = turn.catch(() => undefined);
    return turn.finally(() => this.asked++);
  }

  services(): string[] {
    return this.session.services();
  }

  needsAuth(): string[] {
    return this.session.needsAuth?.() ?? [];
  }

  close(): void {
    this.session.close();
  }
}

/** Serve newline-JSON requests on a unix socket. Every connection is one request, one reply. */
export function serveRequests(
  sock: string,
  handle: (req: BrokerRequest) => Promise<BrokerReply>,
): { ready: Promise<void>; close: () => void } {
  rmSync(sock, { force: true });
  const server = createServer((socket: Socket) => {
    let raw = '';
    socket.on('data', (d: Buffer) => {
      raw += d.toString();
      const at = raw.indexOf('\n');
      if (at === -1) return;
      let req: BrokerRequest;
      try {
        req = JSON.parse(raw.slice(0, at)) as BrokerRequest;
      } catch {
        socket.end(`${JSON.stringify({ ok: false, text: 'unreadable request' })}\n`);
        return;
      }
      void handle(req)
        .catch((err: unknown) => ({ ok: false, text: err instanceof Error ? err.message : String(err) }))
        .then(reply => socket.end(`${JSON.stringify(reply)}\n`));
    });
    socket.on('error', () => undefined);
  });
  const ready = new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(sock, () => resolve());
  });
  return {
    ready,
    close: () => {
      server.close();
      rmSync(sock, { force: true });
    },
  };
}

/** Send one request to the host's socket and wait for its reply. */
export function askSocket(sock: string, req: BrokerRequest): Promise<BrokerReply> {
  return new Promise((resolve, reject) => {
    const socket = connect(sock);
    let raw = '';
    socket.on('connect', () => socket.write(`${JSON.stringify(req)}\n`));
    socket.on('data', (d: Buffer) => (raw += d.toString()));
    socket.on('end', () => {
      try {
        resolve(JSON.parse(raw.trim()) as BrokerReply);
      } catch {
        reject(new Error('the MCP hub hung up without an answer'));
      }
    });
    socket.on('error', reject);
  });
}
