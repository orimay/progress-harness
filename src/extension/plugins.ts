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
}

let choice: AgentChoice = { skillsOff: {}, pluginsOn: [] };

export function setAgentChoice(next: AgentChoice): void {
  choice = { skillsOff: { ...next.skillsOff }, pluginsOn: [...next.pluginsOn] };
}

/** The skills switched off for the folder holding `cwd` — the deepest one, when folders nest.
 *  None without a cwd, or in a folder nobody chose for. */
export function skillsOffFor(cwd?: string): string[] {
  if (!cwd) return [];
  const here = resolve(cwd) + sep;
  const folder = Object.keys(choice.skillsOff)
    .filter(root => here.startsWith(resolve(root) + sep))
    .sort((a, b) => resolve(b).length - resolve(a).length)[0];
  return folder ? choice.skillsOff[folder] : [];
}

/** The tracker's own old plugin: its Stop hook blocks any turn while work is open. Never on. */
export function pluginAllowed(id: string): boolean {
  return !id.startsWith('progress-guide@');
}

/**
 * `--settings` for a spawned claude: every plugin the workspace or the user enabled is OFF unless
 * chosen, chosen ones ON, and the skills chosen off for `cwd`'s folder hidden (`skillOverrides`; plugin skills ignore it,
 * so they follow their plugin).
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
  const off = skillsOffFor(cwd);
  const skills = Object.fromEntries(off.map(name => [name, 'off']));
  const settings = {
    ...extra,
    ...(names.size > 0 ? { enabledPlugins: plugins } : {}),
    ...(off.length > 0 ? { skillOverrides: skills } : {}),
  };
  return Object.keys(settings).length === 0 ? [] : ['--settings', JSON.stringify(settings)];
}

/**
 * Env for a spawned opencode. Paths outside the run's cwd are allowed: opencode asks for them by
 * default, `opencode run` has nobody to answer, rejects the call and ends the session mid-turn.
 * Any other denied call keeps the loop going (`continue_loop_on_deny`): the model gets the
 * rejection as a tool error and carries on, where by default the run ends after that step.
 * The skills chosen off for `cwd`'s folder are denied, which drops them from its skill list.
 */
export function opencodeSpawnEnv(cwd?: string): Record<string, string> {
  const off = skillsOffFor(cwd);
  const skill = Object.fromEntries(off.map(name => [name, 'deny']));
  const permission = {
    external_directory: 'allow',
    ...(off.length > 0 ? { skill } : {}),
  };
  return {
    OPENCODE_CONFIG_CONTENT: JSON.stringify({ permission, experimental: { continue_loop_on_deny: true } }),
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
