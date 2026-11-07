/**
 * WHICH SKILLS AND PLUGINS EVERY SPAWNED AGENT GETS — set on the Profiles tab. Skills are chosen PER
 * FOLDER (`progressHarness.skillsOffByFolder`): an agent gets the choice of the folder its cwd is in,
 * since each project needs its own set. Plugins are one choice for workers, triage, judges and MCP
 * brokers alike (`progressHarness.pluginsOn`). Skills default ON, plugins default OFF: a plugin brings its hooks, and a Stop hook that refuses to
 * end a turn while the tracker has open work wedged every judge and worker (see `judgeCommand`).
 *
 * The host sets the choice once it reads its config (`setAgentChoice`); the command builders read it.
 */
import { existsSync, readFileSync } from 'fs';
import { homedir } from 'os';
import { join, resolve, sep } from 'path';

export interface AgentChoice {
  /** Per folder root, the skill names hidden from agents run in that folder. */
  skillsOff: Record<string, string[]>;
  /** Claude plugin ids (`name@marketplace`) switched on for every agent. */
  pluginsOn: string[];
  /** CLAUDE.md and rule files kept out of every agent's prompt, as globs (`claude-md.ts`). */
  claudeMdExcludes?: string[];
}

let choice: AgentChoice = { skillsOff: {}, pluginsOn: [], claudeMdExcludes: [] };

export function setAgentChoice(next: AgentChoice): void {
  choice = {
    skillsOff: { ...next.skillsOff },
    pluginsOn: [...next.pluginsOn],
    claudeMdExcludes: [...(next.claudeMdExcludes ?? [])],
  };
}

export function claudeMdExcludes(): string[] {
  return choice.claudeMdExcludes ?? [];
}

/** Per folder root, every skill name the host's scan found there (`agent-extras.ts`). */
let known: Record<string, string[]> = {};

/** The host's scan of `root` finished: these are the skills agents run there are offered. */
export function setKnownSkills(root: string, names: string[]): void {
  known = { ...known, [root]: [...names] };
}

/** `byFolder`'s entry for the folder holding `cwd` — the deepest one, when folders nest. */
function forFolder(byFolder: Record<string, string[]>, cwd?: string): string[] {
  if (!cwd) return [];
  const here = resolve(cwd) + sep;
  const folder = Object.keys(byFolder)
    .filter(root => here.startsWith(resolve(root) + sep))
    .sort((a, b) => resolve(b).length - resolve(a).length)[0];
  return folder ? byFolder[folder] : [];
}

/** The skills switched off for the folder holding `cwd`. None without a cwd, or in a folder nobody
 *  chose for. */
export function skillsOffFor(cwd?: string): string[] {
  return forFolder(choice.skillsOff, cwd);
}

/** The skills an agent in `cwd` is offered: what the scan found there, less the ones switched off.
 *  None before the scan. A claude.ai skill switched off by its bare name (`docx` for
 *  `anthropic-skills:docx`) is off too: the CLI reads an override under the full name first, so a
 *  `name-only` there would switch it back on. */
export function skillsOnFor(cwd?: string): string[] {
  const off = new Set(skillsOffFor(cwd));
  return forFolder(known, cwd).filter(name => !off.has(name) && !off.has(name.split(':').pop()!));
}

/** The tracker's own old plugin: its Stop hook blocks any turn while work is open. Never on. */
export function pluginAllowed(id: string): boolean {
  return !id.startsWith('progress-guide@');
}

/**
 * `--settings` for a spawned claude: every plugin the workspace or the user enabled is OFF unless
 * chosen, chosen ones ON, and the skills chosen off for `cwd`'s folder hidden (`skillOverrides`; plugin skills ignore it,
 * so they follow their plugin). Every other skill the scan found is `name-only`: listed without its
 * description, still callable; the brief's tag line and the `skills` page stand in for the
 * descriptions. MEASURED 2026-10-05, 25 skills: listing 7,750 -> 524 chars, -1,801 tokens per turn.
 * Overrides are keyed by exact name (CLI 2.1.289 has no wildcard), so before the scan nothing is.
 *
 * Plugins are read from the same files the CLI reads (`<cwd>/.claude/settings*.json` and
 * `~/.claude/…`), because a plugin has to be named to be disabled — and the project file WINS over
 * `~/.claude`, so a plugin switched off for the user is still on for anything run in that project.
 * `extra` is merged in, since the CLI takes one `--settings`; nothing to say omits the flag.
 */
export function agentSettingsArgs(cwd?: string, extra?: Record<string, unknown>): string[] {
  const names = new Set<string>();
  for (const file of [
    cwd ? join(cwd, '.claude', 'settings.json') : undefined,
    cwd ? join(cwd, '.claude', 'settings.local.json') : undefined,
    join(homedir(), '.claude', 'settings.json'),
  ]) {
    if (!file || !existsSync(file)) continue;
    try {
      const parsed = JSON.parse(readFileSync(file, 'utf8')) as {
        enabledPlugins?: Record<string, unknown>;
      };
      for (const name of Object.keys(parsed.enabledPlugins ?? {})) names.add(name);
    } catch {
      // A settings file we cannot read is one we cannot name plugins from — the run still happens.
    }
  }
  const on = new Set(choice.pluginsOn.filter(pluginAllowed));
  for (const id of on) names.add(id);
  const plugins = Object.fromEntries([...names].map(name => [name, on.has(name)]));
  const skills = Object.fromEntries([
    ...skillsOnFor(cwd).map(name => [name, 'name-only']),
    ...skillsOffFor(cwd).map(name => [name, 'off']),
  ]);
  const settings = {
    ...extra,
    ...(names.size > 0 ? { enabledPlugins: plugins } : {}),
    ...(Object.keys(skills).length > 0 ? { skillOverrides: skills } : {}),
  };
  return Object.keys(settings).length === 0 ? [] : ['--settings', JSON.stringify(settings)];
}

/**
 * Env for a spawned opencode. Paths outside the run's cwd are allowed: opencode asks for them by
 * default, `opencode run` has nobody to answer, rejects the call and ends the session mid-turn.
 * Any other denied call keeps the loop going (`continue_loop_on_deny`): the model gets the
 * rejection as a tool error and carries on, where by default the run ends after that step.
 * Every skill is denied, which drops the whole list from its prompt: OpenCode has no name-only
 * listing, so its workers find skills through the brief's tag line and the `skills` page, and load
 * one by reading the `SKILL.md` path that page prints.
 * Shell commands get 10 minutes, as Claude Code's do: opencode's own default of 120s killed a
 * `guide step` complete call whose checks ran longer, and the model saw a failure.
 */
export function opencodeSpawnEnv(): Record<string, string> {
  const permission = { external_directory: 'allow', skill: { '*': 'deny' } };
  return {
    OPENCODE_CONFIG_CONTENT: JSON.stringify({ permission, experimental: { continue_loop_on_deny: true } }),
    OPENCODE_EXPERIMENTAL_BASH_DEFAULT_TIMEOUT_MS: String(10 * 60_000),
  };
}

/**
 * NO MCP SERVERS in anything the harness spawns. `--strict-mcp-config` with no `--mcp-config` loads
 * none from settings; the env keeps the account's claude.ai connectors out. Their tool schemas
 * alone put ~180-240K tokens into a run's second turn, past the context cap, so every worker died
 * before doing anything.
 */
export const NO_MCP_ARGS = ['--strict-mcp-config'];

/** Env for a spawned claude: no claude.ai connectors, and the account's config dir when set. */
export function claudeSpawnEnv(configDir: string): Record<string, string> {
  return {
    ENABLE_CLAUDEAI_MCP_SERVERS: 'false',
    ...(configDir ? { CLAUDE_CONFIG_DIR: configDir } : {}),
  };
}
