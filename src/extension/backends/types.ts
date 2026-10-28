/**
 * ONE AGENT CLI THE HARNESS CAN RUN — claude, opencode, or whatever comes next. Everything that
 * differs between CLIs lives behind this interface, in that CLI's own file; the rest of the
 * extension asks the registry (`./index.ts`) for a profile's backend and never names a CLI.
 *
 * Adding a CLI: write one file implementing this, add it to `BACKENDS`.
 */
import type {
  DiscoveredAccount,
  EffortLevel,
  ModelInfo,
  PluginEntry,
  Profile,
  SkillOrigin,
} from '../../shared/protocol.ts';
import type { AuthStatus } from '../auth-status.ts';
import type { LoginRun } from '../claude-login.ts';
import type { AgentSession, BrokerSpec } from '../../tracker/mcp-broker.ts';

/** A command line to spawn: binary, argv, and env added to the host's. */
export interface SpawnCommand {
  args: string[];
  cmd: string;
  env: Record<string, string>;
}

/**
 * ONE AGENT RUN, SAID ONCE FOR EVERY CLI. The role modules decide it (what a worker, judge or
 * vision run may do); a backend only spells it in its own flags. A CLI with no flag for a field
 * holds the agent to it by prompt alone.
 */
export interface RunSpec {
  profile: Profile;
  model: string;
  effort?: EffortLevel;
  /** The project the run works in: where its settings are read and its session is filed. */
  cwd?: string;
  /** Every tool the agent is shown, in claude's names. */
  tools: string[];
  /** Tools it may use unasked; nothing else is allowed. Unset = every shown tool, no asking. */
  allowed?: string[];
  /** Tools it may never use, whatever else says. */
  denied?: string[];
  maxTurns?: number;
  /** Whether skills and slash commands are offered. */
  slashCommands: boolean;
  /** Hooks the host adds to the agent's turns (claude's settings shape). */
  hooks?: Record<string, unknown>;
  /** Flags that continue or name the run's conversation (`worker-sessions.ts`). */
  sessionArgs?: string[];
  /** Standing instructions, the same for every run of one role in one folder — see
   *  `AgentBackend.systemPrompt` for where they go. */
  system?: string;
}

/** A worker conversation as recorded (`worker-sessions.ts`): which backend, and what that backend
 *  needs to find it again (a session id and file, a title). */
export interface SessionRecord {
  backend: string;
  [field: string]: string;
}

/** A new conversation for one worker run. */
export interface NewSession {
  /** Flags that start it under the name the harness chose. */
  args: string[];
  record: SessionRecord;
  /** The file the CLI will write it to, when it keeps one per session. */
  transcript?: string;
}

/** Where to look for one run's transcript, and what the host knows about it. */
export interface TranscriptQuery {
  cwd: string;
  /** Epoch ms the run started. A file untouched since well before that belongs to another run. */
  startedAt: number;
  /** The run's account config dir. A worker on a non-default account writes its transcripts under
   *  that directory, and looking in the default one instead is how every such run reached its judge
   *  with "(its transcript could not be located)" (2026-09-26). */
  configDir?: string;
  /** The session the harness recorded when it spawned this run (`recordedSession`). A record that
   *  names the run's transcript exactly means nothing is guessed from the directory. */
  recorded?: SessionRecord;
  /** Test seam: the home directory the CLIs store under. */
  home?: string;
  /** Test seam: when a transcript was last written and when it was CREATED. Birth time is what
   *  tells this run's session from a stranger's, and no test can backdate a real file's. */
  statFile?: (path: string) => null | { at: number; born: number };
}

/** What locates a CLI's transcript store, without the run's own details. */
export type StoreQuery = Pick<TranscriptQuery, 'configDir' | 'cwd' | 'home'>;

export interface SkillInfo {
  /** The claude profiles (`Profile.name`) whose workers see it. */
  accounts?: string[];
  /** Who wrote it, from its frontmatter (`author:` or `metadata.author`); absent when it names nobody. */
  author?: string;
  description: string;
  /** Its SKILL.md, when the lister knows the file. */
  location?: string;
  name: string;
  origin?: SkillOrigin;
}

/** A roster read off the installed CLI, and where it came from in the user's words. */
export interface Roster {
  models: ModelInfo[];
  note: string;
}

/** Sign-in state and browser sign-in, for a CLI whose accounts can be signed out. An account is
 *  named by its config directory (`Profile.configDir`, `''` = the CLI's own default). */
export interface BackendAuth {
  /** Ask the CLI who is signed in. Never rejects: what cannot be told is `unknown`. */
  probe(bin: string, configDir: string): Promise<AuthStatus>;
  /** The browser sign-in, into `configDir`. */
  login(opts: { bin: string; configDir: string; email?: string; onUrl?: (url: string) => void }): LoginRun;
  /** Where the panel adds accounts: one config directory each. Unset = it adds none. */
  accountsRoot?(): string;
}

/** A cap's reset, asked of the provider when the CLI named none — or why the provider names none. */
export type CapReset =
  | {
      at: number;
      /** Where the time came from, printed beside the countdown. */
      label: string;
    }
  | { why: string };

/** Tool calls read off a transcript chunk: those it starts (with when) and those it answers. */
export interface ToolCalls {
  opened: { id: string; at: number }[];
  closed: string[];
  /** Output files of commands left running in the background, which the harness watches. */
  outputs?: string[];
}

export interface AgentBackend {
  /** Stored on every profile (`Profile.backend`). Never renamed: stored settings join on it. */
  readonly id: string;
  /** How the Profiles tab names the CLI. */
  readonly label: string;
  /** The executable's name; also how an adopted worker's recorded command is recognised. */
  readonly binName: string;
  /** Env var that may name the binary when it is not on PATH. */
  readonly binEnv?: string;
  /** `run` in this CLI's flags. */
  command(run: RunSpec, bin: string): SpawnCommand;
  /** `command` sends `RunSpec.system` as the CLI's own system prompt. Unset = it does not, and the
   *  caller sends it on stdin after the prompt (`workerStdin`). */
  readonly systemPrompt?: boolean;
  /** A long-lived MCP broker on one account and model. */
  broker(profile: Profile, model: string, bin: string): BrokerSpec;
  /** The live session behind a broker spec this backend made. */
  brokerSession(spec: BrokerSpec, cwd: string, log?: (line: string) => void): AgentSession;
  /** Where this CLI keeps a run's transcript, named to the judge when nothing is found there. */
  transcriptStore(q: StoreQuery): string;
  /** How a judge finds and reads one run's transcript; none when nothing is found. */
  transcriptHints(q: TranscriptQuery): string[];
  /** Start a conversation the harness names, so the judge and the context meter find it exactly. */
  newSession?(ctx: { root: string; key: string; profile: Profile; home?: string }): NewSession;
  /** The context size of the latest turn in a chunk of this CLI's transcript (for the context cap). */
  contextOf?(chunk: string): number | undefined;
  /** The tool calls a chunk of this CLI's transcript opens and closes (for the silence judge). */
  toolCallsOf?(chunk: string): ToolCalls;
  /** Skills only the CLI itself can list (its own built-ins and sources), for agents run in `root`
   *  as any of `profiles`. */
  listSkills?(bin: string, root: string | undefined, profiles: Profile[]): Promise<SkillInfo[]>;
  /** Plugins this CLI can load, when it has any. */
  plugins?(root: string | undefined): Promise<PluginEntry[]>;
  /** The models the installed CLI offers; none when it cannot say. */
  discoverModels(bin: string): Promise<Roster>;
  /** Every account this CLI can run as on this machine, in panel order. */
  accounts(): Promise<DiscoveredAccount[]>;
  /** The account a profile stored before profiles were account-bound always ran as. */
  legacyAccountId(profile: Profile): string;
  auth?: BackendAuth;
  /** When a capped model is back, when the CLI's own message named no time. */
  capReset?(model: string, bin: string): Promise<CapReset | undefined>;
  /** A cap one model hits is the account's budget, so any model answering disproves it — except a
   *  weekly cap, which a model may have of its own (Fable). Unset = each model is capped alone. */
  capsSpanModels?: boolean;
}
