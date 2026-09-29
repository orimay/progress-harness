/**
 * WHICH SKILLS AND PLUGINS EVERY SPAWNED AGENT GETS — one choice for workers, triage, judges and MCP
 * brokers alike, set on the Profiles tab (`progressHarness.skillsOff`, `progressHarness.pluginsOn`).
 * Skills default ON, plugins default OFF: a plugin brings its hooks, and a Stop hook that refuses to
 * end a turn while the tracker has open work wedged every judge and worker (see `judgeCommand`).
 *
 * The host sets the choice once it reads its config (`setAgentChoice`); the command builders read it.
 */
import { existsSync, readFileSync } from 'fs';
import { homedir } from 'os';
import { join } from 'path';

export interface AgentChoice {
  /** Skill names hidden from every agent. */
  skillsOff: string[];
  /** Claude plugin ids (`name@marketplace`) switched on for every agent. */
  pluginsOn: string[];
}

let choice: AgentChoice = { skillsOff: [], pluginsOn: [] };

export function setAgentChoice(next: AgentChoice): void {
  choice = { skillsOff: [...next.skillsOff], pluginsOn: [...next.pluginsOn] };
}

/** The tracker's own old plugin: its Stop hook blocks any turn while work is open. Never on. */
export function pluginAllowed(id: string): boolean {
  return !id.startsWith('progress-guide@');
}

/**
 * `--settings` for a spawned claude: every plugin the workspace or the user enabled is OFF unless
 * chosen, chosen ones ON, and chosen-off skills hidden (`skillOverrides`; plugin skills ignore it,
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
  const skills = Object.fromEntries(choice.skillsOff.map(name => [name, 'off']));
  const settings = {
    ...extra,
    ...(names.size > 0 ? { enabledPlugins: plugins } : {}),
    ...(choice.skillsOff.length > 0 ? { skillOverrides: skills } : {}),
  };
  return Object.keys(settings).length === 0 ? [] : ['--settings', JSON.stringify(settings)];
}

/** Env for a spawned opencode: chosen-off skills denied, which drops them from its skill list. */
export function opencodeSpawnEnv(): Record<string, string> {
  if (choice.skillsOff.length === 0) return {};
  const skill = Object.fromEntries(choice.skillsOff.map(name => [name, 'deny']));
  return { OPENCODE_CONFIG_CONTENT: JSON.stringify({ permission: { skill } }) };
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
