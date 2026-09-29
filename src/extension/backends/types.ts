/**
 * ONE AGENT CLI THE HARNESS CAN RUN — claude, opencode, or whatever comes next. Everything that
 * differs between CLIs lives behind this interface, in that CLI's own file; the rest of the
 * extension asks the registry (`./index.ts`) for a profile's backend and never names a CLI.
 *
 * Adding a CLI: write one file implementing this, add it to `BACKENDS`.
 */
import type { EffortLevel, PluginEntry, Profile } from '../../shared/protocol.ts';
import type { AgentSession, BrokerSpec } from '../../tracker/mcp-broker.ts';
import type { OpencodeSession, WorkerSession } from '../worker-sessions.ts';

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
  recorded?: OpencodeSession | WorkerSession;
  /** Test seam: the home directory the CLIs store under. */
  home?: string;
  /** Test seam: when a transcript was last written and when it was CREATED. Birth time is what
   *  tells this run's session from a stranger's, and no test can backdate a real file's. */
  statFile?: (path: string) => null | { at: number; born: number };
}

/** What locates a CLI's transcript store, without the run's own details. */
export type StoreQuery = Pick<TranscriptQuery, 'configDir' | 'cwd' | 'home'>;

export interface SkillInfo {
  description: string;
  name: string;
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
  /** A long-lived MCP broker on one account and model. */
  broker(profile: Profile, model: string, bin: string): BrokerSpec;
  /** The live session behind a broker spec this backend made. */
  brokerSession(spec: BrokerSpec, cwd: string, log?: (line: string) => void): AgentSession;
  /** Where this CLI keeps a run's transcript, named to the judge when nothing is found there. */
  transcriptStore(q: StoreQuery): string;
  /** How a judge finds and reads one run's transcript; none when nothing is found. */
  transcriptHints(q: TranscriptQuery): string[];
  /** Folders of `<skill>/SKILL.md` this CLI reads for agents run in `root` as any of `profiles`. */
  skillDirs?(root: string | undefined, profiles: Profile[]): string[];
  /** Skills only the CLI itself can list (its own built-ins and sources). */
  listSkills?(bin: string): Promise<SkillInfo[]>;
  /** Plugins this CLI can load, when it has any. */
  plugins?(root: string | undefined): PluginEntry[];
}
