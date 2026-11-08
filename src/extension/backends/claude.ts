/** Claude Code (`claude -p`). */
import { randomUUID } from 'crypto';
import { existsSync, readdirSync, realpathSync, statSync } from 'fs';
import { homedir } from 'os';
import { join } from 'path';
import type { AgentBackend, StoreQuery, ToolCalls } from './types.ts';
import { ClaudeSession } from '../../tracker/mcp-broker.ts';
import { claudeSkills, scanPlugins } from '../agent-extras.ts';
import { probeAuthStatus } from '../auth-status.ts';
import { startClaudeLogin } from '../claude-login.ts';
import { agentSettingsArgs, claudeMdExcludes, claudeSpawnEnv, NO_MCP_ARGS } from '../plugins.ts';
import {
  claudeAccountsRoot,
  claudeLegacyAccountId,
  readClaudeAccounts,
} from './claude-accounts.ts';
import { claudeMdText } from './claude-md.ts';
import { discoverClaudeModels } from './claude-models.ts';

/**
 * WHICH CLAUDE ACCOUNT a run is. There is no flag for it: claude 2.1.275 has no `--profile` (it
 * answers `error: unknown option '--profile'`), and the account is selected entirely by
 * CLAUDE_CONFIG_DIR — the config directory carrying that account's own sign-in. Empty/absent means
 * the CLI's own default config, i.e. the account it is signed in as, and then the variable is NOT
 * set at all rather than set to a default path: setting it would move the default account's config
 * out from under it (its json lives at `~/.claude.json`, outside `~/.claude`), which is exactly the
 * breakage this flag-free mechanism avoids.
 */
const configDirOf = (profile: { configDir?: string }): string => profile.configDir ?? '';

function transcriptStore(q: StoreQuery): string {
  const home = q.home ?? homedir();
  // claude writes one JSONL per session under a directory named after the working directory, with
  // every non-alphanumeric character replaced by a dash.
  const slug = q.cwd.replace(/[^a-zA-Z0-9]/g, '-');
  // oxlint-disable-next-line typescript/prefer-nullish-coalescing -- an EMPTY CLAUDE_CONFIG_DIR means the default, which `??` would keep.
  return join(q.configDir || join(home, '.claude'), 'projects', slug);
}

/** `cwd` as the CLI records it: symlinks resolved (`/tmp` is `/private/tmp` on macOS). */
function realCwd(cwd: string): string {
  try {
    return realpathSync(cwd);
  } catch {
    /* a cwd that does not exist yet is spelled as given */
    return cwd;
  }
}

/**
 * The file the claude CLI keeps a session in: one JSONL per session, under a directory named
 * after the REAL working directory with every non-alphanumeric character replaced by a dash
 * (`/tmp/x` is recorded as `-private-tmp-x` on macOS). `configDir` empty = the CLI's own default.
 */
export function claudeTranscriptPath(
  configDir: string,
  cwd: string,
  sessionId: string,
  home = homedir(),
): string {
  const slug = realCwd(cwd).replace(/[^a-zA-Z0-9]/g, '-');
  return join(configDir || join(home, '.claude'), 'projects', slug, `${sessionId}.jsonl`);
}

/**
 * The context size of the LATEST assistant turn in a chunk of transcript JSONL: everything the
 * model was sent for it — fresh input, cache reads and cache writes. Undefined when the chunk holds
 * no assistant turn with usage. Lines that do not parse (a partial last line) are skipped.
 */
export function contextOfTranscript(jsonl: string): number | undefined {
  let latest: number | undefined;
  for (const line of jsonl.split('\n')) {
    if (!line.includes('"usage"')) continue;
    try {
      const entry = JSON.parse(line) as {
        type?: string;
        message?: {
          usage?: {
            input_tokens?: number;
            cache_read_input_tokens?: number;
            cache_creation_input_tokens?: number;
          };
        };
      };
      const usage = entry.type === 'assistant' ? entry.message?.usage : undefined;
      if (!usage) continue;
      latest =
        (usage.input_tokens ?? 0) +
        (usage.cache_read_input_tokens ?? 0) +
        (usage.cache_creation_input_tokens ?? 0);
    } catch {
      /* a line still being written */
    }
  }
  return latest;
}

interface ToolPart {
  type?: string;
  id?: string;
  name?: string;
  input?: { command?: string };
  tool_use_id?: string;
  content?: unknown;
}

/** The result Bash gives a command it moved to the background (run_in_background, or the 10-min
 *  cap): `Command running in background with ID: b1. Output is being written to: <path>. You …` */
const BACKGROUNDED = /Output is being written to: (\S+?)\.?(?:\s|$)/;

/** A shell job the worker started itself, as the brief shows it: `<cmd> > <file> 2>&1 & echo $!`.
 *  A lone `&`, not `&&`. */
const SHELL_JOB = />\s*(\S+)\s+2>&1\s*&(?!&)/;

function resultText(content: unknown): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return (content as { text?: unknown }[]).map(c => (typeof c.text === 'string' ? c.text : '')).join('\n');
}

/**
 * The tool calls a chunk of a claude transcript opens and closes: each `tool_use` with the time its
 * turn was written, each `tool_result` by the id it answers, and the output file of each command
 * left running in the background. Lines that do not parse are skipped.
 */
export function toolCallsOfTranscript(jsonl: string): ToolCalls {
  const calls: ToolCalls = { opened: [], closed: [] };
  for (const line of jsonl.split('\n')) {
    if (!line.includes('"tool_use"') && !line.includes('"tool_result"')) continue;
    try {
      const entry = JSON.parse(line) as {
        timestamp?: string;
        message?: { content?: unknown };
      };
      const content = entry.message?.content;
      if (!Array.isArray(content)) continue;
      const at = Date.parse(entry.timestamp ?? '');
      for (const part of content as ToolPart[]) {
        if (part.type === 'tool_use' && part.id) {
          calls.opened.push({ id: part.id, at: Number.isNaN(at) ? Date.now() : at });
          const job = part.name === 'Bash' ? SHELL_JOB.exec(part.input?.command ?? '') : null;
          if (job) (calls.outputs ??= []).push(job[1]);
        }
        if (part.type === 'tool_result' && part.tool_use_id) {
          calls.closed.push(part.tool_use_id);
          const moved = BACKGROUNDED.exec(resultText(part.content));
          if (moved) (calls.outputs ??= []).push(moved[1]);
        }
      }
    } catch {
      /* a line still being written */
    }
  }
  return calls;
}

export const claudeBackend: AgentBackend = {
  id: 'claude',
  label: 'Claude Code',
  binName: 'claude',
  systemPrompt: true,

  command(run, bin) {
    const args = ['-p', '--model', run.model];
    if (run.effort) args.push('--effort', run.effort);
    if (run.allowed) {
      // NOBODY IS THERE TO ANSWER A PERMISSION PROMPT. The default (`--permission-prompts host`)
      // sends anything outside the allow-list to an SDK host that this spawn does not have, and the
      // run then waits on an answer that can never arrive — until the timeout kills it. `none`
      // denies it instead, which is the whole intent of an allow-list.
      args.push('--allowedTools', run.allowed.join(','), '--permission-prompts', 'none');
    } else {
      args.push('--dangerously-skip-permissions');
    }
    args.push('--output-format', 'text');
    if (run.denied?.length) args.push('--disallowedTools', run.denied.join(','));
    if (run.maxTurns !== undefined) args.push('--max-turns', String(run.maxTurns));
    // --exclude-dynamic-system-prompt-sections keeps the system prompt byte-identical across
    // runs so Anthropic's prefix cache hits on it every turn. Per-machine bits (cwd/env/VCS state)
    // move to the first user message instead. Only applies with the DEFAULT system prompt — so
    // never add --system-prompt to this command line, or the caching benefit (and the flag)
    // silently stop applying. `--append-system-prompt` keeps the default prompt: MEASURED
    // 2026-10-02, a second fresh session with the brief's rules appended read 10.4K from the cache
    // on its first turn where it read 6.0K without them.
    args.push('--exclude-dynamic-system-prompt-sections', ...NO_MCP_ARGS);
    // The CLAUDE.md files ride the system prompt too: the CLI would put them in the first user
    // message, written to the cache fresh every run (MEASURED 2026-10-02: ~2.5k), so its own
    // loading is switched off and the same files are sent here (`claude-md.ts`).
    const claudeMd = run.cwd
      ? claudeMdText(run.cwd, configDirOf(run.profile), undefined, undefined, claudeMdExcludes())
      : '';
    const system = [claudeMd, run.system].filter(Boolean).join('\n\n');
    if (system) args.push('--append-system-prompt', system);
    // `--allowedTools` only gates permission; every tool's schema is still loaded on every turn.
    // MEASURED 2026-09-26: `claude -p` first-turn context 28.7K by default, 17.1K with the tool set
    // narrowed and slash commands off. So a run is handed only the tools it is meant to use.
    args.push('--tools', run.tools.join(','));
    if (!run.slashCommands) args.push('--disable-slash-commands');
    if (run.sessionArgs) args.push(...run.sessionArgs);
    args.push(...agentSettingsArgs(run.cwd, run.hooks ? { hooks: run.hooks } : undefined));
    const env = claudeSpawnEnv(configDirOf(run.profile));
    if (run.cwd) env.CLAUDE_CODE_DISABLE_CLAUDE_MDS = '1';
    // On a subscription the CLI defaults to the 1-hour cache, whose writes cost 2x input against
    // 1.25x for 5 minutes. MEASURED 2026-10-01: 37 of 13,463 gaps between worker turns were
    // longer than 5 minutes, so the hour buys nothing. RE-MEASURED 2026-10-21 over 2026-10-14..21
    // (`scripts/cache-ttl.py --since 2026-10-14`): expired-cache re-writes were 6.5% of task-lane
    // spend, and 1h would have cost task workers +14.8% ($987 vs $860), validate +23.5%, triage
    // +36.8%, judge +47.4%. Every single day came out dearer; only a 10h flaky-test hunt was cheaper.
    env.CLAUDE_CODE_PROMPT_CACHE_TTL = '5m';
    // A Bash call past 5 minutes lets that cache expire under it. MEASURED 2026-10-25: 9 of 10
    // task-worker cache re-writes in the 10h to 2026-10-21 23:30 CEST came 2-21 s after a Bash
    // call of 328-1058 s (`timeout 540 npx vp test ...`); the brief's "no Bash over 4 min" went
    // unheeded. 4.5 min still fits a 240 s wait slice.
    env.BASH_MAX_TIMEOUT_MS = '270000';
    // The first user message carries the auto-memory section and a gitStatus snapshot, written to
    // the cache fresh every run. Workers keep memory in the tracker and ask the repo themselves, so
    // both are off.
    // MEASURED 2026-10-25, claude 2.1.305, `claude -p` with a unique appended system prompt:
    // first-turn cache write 11,538 -> 6,170 tokens (memory alone 6,452, VCS state alone 11,109).
    env.CLAUDE_CODE_DISABLE_AUTO_MEMORY = '1';
    env.CLAUDE_CODE_DISABLE_GIT_INSTRUCTIONS = '1';
    return { cmd: bin, args, env };
  },

  /**
   * The broker is the one process on the account that DOES load MCP servers, so it gets none of
   * `NO_MCP_ARGS` and none of `claudeSpawnEnv`'s connector switch. `--disable-slash-commands` is
   * left off on purpose: it disables `/clear`, which is how every request gets a fresh context.
   * Only `ToolSearch` among built-ins: MCP tool schemas stay deferred and load when searched.
   * MEASURED 2026-10-04: ~243K input tokens per ask with every schema loaded, 11,756 deferred.
   */
  broker(profile, model, bin) {
    const configDir = configDirOf(profile);
    return {
      backend: 'claude',
      model,
      cmd: bin,
      args: [
        '-p',
        '--model',
        model,
        '--input-format',
        'stream-json',
        '--output-format',
        'stream-json',
        '--verbose',
        '--tools=ToolSearch',
        '--permission-mode',
        'bypassPermissions',
        '--exclude-dynamic-system-prompt-sections',
        ...agentSettingsArgs(),
      ],
      env: configDir ? { CLAUDE_CONFIG_DIR: configDir } : ({} as Record<string, string>),
    };
  },

  brokerSession: (spec, cwd, log) => new ClaudeSession(spec, cwd, undefined, log),

  transcriptStore,

  // A session id the harness chose, so the file is known before the CLI writes it.
  newSession({ root, profile, home }) {
    const sessionId = randomUUID();
    const transcript = claudeTranscriptPath(configDirOf(profile), root, sessionId, home);
    return {
      args: ['--session-id', sessionId],
      record: { backend: 'claude', sessionId, transcript },
      transcript,
    };
  },

  contextOf: contextOfTranscript,
  toolCallsOf: toolCallsOfTranscript,

  transcriptHints(q) {
    // THE HARNESS KNOWS THE FILE. It chose the session id at spawn and recorded where the CLI
    // writes it, so the directory guess below is only for a run with no record (triage, or one
    // from before the record existed). Other runs write into the same directory at the same time,
    // and the guess has handed a judge the wrong one before (2026-09-17, below).
    const recorded = q.recorded?.transcript;
    if (recorded && existsSync(recorded)) {
      return [
        `claude writes this run's transcript as JSONL. Harness recorded its exact file when it spawned worker: ${recorded}`,
        'Read that file and no other: every other file in its directory belongs to another session.',
        'Read end of it with: tail -c 60000 <path> — each line is one event; last entries it wrote are what it was doing, and a `tool_use` with no `tool_result` after it is what it is BLOCKED ON.',
      ];
    }
    const dir = transcriptStore(q);
    let names: string[];
    try {
      names = readdirSync(dir).filter(n => n.endsWith('.jsonl'));
    } catch {
      return [];
    }
    // The five minutes of slack cover a clock skew, not a different session.
    const floor = q.startedAt - 300_000;
    const files = names
      .map(name => {
        try {
          const st = q.statFile
            ? q.statFile(join(dir, name))
            : (({ mtimeMs, birthtimeMs, ctimeMs }) => ({
                at: mtimeMs,
                born: birthtimeMs || ctimeMs,
              }))(statSync(join(dir, name)));
          return st ? { name, at: st.at, born: st.born } : null;
        } catch {
          return null;
        }
      })
      .filter((f): f is { name: string; at: number; born: number } => f !== null && f.at >= floor)
      .sort((a, b) => b.at - a.at);
    if (files.length === 0) return [];
    // THE RUN'S OWN FILE WAS BORN WHEN THE RUN WAS. A `claude -p` worker opens a new session, so a
    // transcript created before this worker started belongs to somebody else — another lane,
    // another window, a person working in the same repo. They all write to this one directory, and
    // offering the newest three by mtime is how a judge came to read a STRANGER'S dead session and
    // rule the live worker a "crashed/orphaned session" (2026-09-17, task aqb4t6 — it was stopped
    // mid-work).
    const own = files.filter(f => f.born >= floor);
    const listed = (own.length > 0 ? own : files).slice(0, 3);
    return [
      `claude writes this run's transcript as JSONL under ${dir}. Most recently written first:`,
      ...listed.map(
        f =>
          `  ${join(dir, f.name)} (started ${new Date(f.born).toISOString()}, last written ${new Date(f.at).toISOString()})`,
      ),
      own.length > 0
        ? 'Those were created after this run started, so one of them is its own.'
        : 'NONE of these was created after this run started — every one of them may belong to another session sharing this directory. Confirm before you trust it (see below), and if you cannot, rule on tracker and process list alone.',
      "CONFIRM FILE IS THIS RUN'S before you read anything into it: `head -c 4000 <path>` and check first user message is harness brief for task named above. Transcript that ends in completed tool call and goes quiet is FINISHED session — somebody else's. This worker is still running (see pid above), so its transcript cannot have ended.",
      // Worded to stay clear of the provider's `reasoning_extraction` safeguard, same as the worker
      // brief (see `model-refusal.ts`): "what it was thinking" reads as asking for a model's own
      // reasoning, "the last entries it wrote" describes exactly the same lines in the same file.
      'Read end of one with: tail -c 60000 <path> — each line is one event; last entries it wrote are what it was doing, and a `tool_use` with no `tool_result` after it is what it is BLOCKED ON.',
    ];
  },

  listSkills: (bin, root, profiles) => claudeSkills(bin, root, profiles),

  plugins: root => scanPlugins(root),

  discoverModels: discoverClaudeModels,

  accounts: readClaudeAccounts,
  legacyAccountId: p => claudeLegacyAccountId(p.configDir),

  // Claude Code prints its reset in the cap sentence itself, so it needs no `capReset`.
  capsSpanModels: true,
  auth: {
    probe: probeAuthStatus,
    login: ({ bin, configDir, email, onUrl }) =>
      startClaudeLogin({ exe: bin, configDir, email, onUrl }),
    accountsRoot: claudeAccountsRoot,
  },
};
