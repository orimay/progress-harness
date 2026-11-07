import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { claudeSkills, lockAuthors, mergeSkills, probedSkillNames, scanPlugins, skillsIn } from './agent-extras.ts';
import { type WorkerBrief, workerCommand } from './agent-runtime.ts';
import { agentSettingsArgs, opencodeSpawnEnv, setAgentChoice, setKnownSkills } from './plugins.ts';

function skill(dir: string, folder: string, front: string): void {
  mkdirSync(join(dir, folder), { recursive: true });
  writeFileSync(join(dir, folder, 'SKILL.md'), `---\n${front}\n---\nbody`);
}

afterEach(() => setAgentChoice({ skillsOff: {}, pluginsOn: [] }));

describe('skill and plugin choice', () => {
  it('hides chosen-off skills and switches on only chosen plugins, for claude', () => {
    const root = mkdtempSync(join(tmpdir(), 'extras-'));
    mkdirSync(join(root, '.claude'));
    writeFileSync(join(root, '.claude', 'settings.json'), JSON.stringify({ enabledPlugins: { 'a@m': true } }));
    setAgentChoice({ skillsOff: { [root]: ['grilling'] }, pluginsOn: ['b@m', 'progress-guide@x'] });
    const settings = JSON.parse(agentSettingsArgs(root, { hooks: {} })[1]);
    expect(settings.enabledPlugins).toMatchObject({ 'a@m': false, 'b@m': true });
    expect(settings.enabledPlugins).not.toHaveProperty('progress-guide@x');
    expect(settings.skillOverrides).toEqual({ grilling: 'off' });
    expect(settings.hooks).toEqual({});
  });

  it('switches off built-in and claude.ai skills for the chosen folder', () => {
    setAgentChoice({ skillsOff: { '/w': ['dataviz', 'anthropic-skills:pdf'] }, pluginsOn: [] });
    expect(JSON.parse(agentSettingsArgs('/w/x')[1]).skillOverrides).toEqual({
      dataviz: 'off',
      'anthropic-skills:pdf': 'off',
    });
  });

  it('allows paths outside cwd for opencode, keeps its loop going past a denial, and denies every skill', () => {
    expect(JSON.parse(opencodeSpawnEnv().OPENCODE_CONFIG_CONTENT)).toEqual({
      permission: { external_directory: 'allow', skill: { '*': 'deny' } },
      experimental: { continue_loop_on_deny: true },
    });
  });

  it('gives opencode shell commands 10 minutes, not its 120s default', () => {
    expect(opencodeSpawnEnv().OPENCODE_EXPERIMENTAL_BASH_DEFAULT_TIMEOUT_MS).toBe(String(10 * 60_000));
  });

  it('keeps a claude.ai skill off when it was switched off by its bare name', () => {
    setKnownSkills('/b', ['anthropic-skills:docx', 'dataviz']);
    setAgentChoice({ skillsOff: { '/b': ['docx'] }, pluginsOn: [] });
    expect(JSON.parse(agentSettingsArgs('/b')[1]).skillOverrides).toEqual({ dataviz: 'name-only', docx: 'off' });
  });

  it('lists every skill the scan found name-only for claude, and keeps chosen-off ones off', () => {
    setKnownSkills('/n', ['dataviz', 'grilling', 'anthropic-skills:pdf']);
    setAgentChoice({ skillsOff: { '/n': ['grilling'] }, pluginsOn: [] });
    expect(JSON.parse(agentSettingsArgs('/n/x')[1]).skillOverrides).toEqual({
      dataviz: 'name-only',
      'anthropic-skills:pdf': 'name-only',
      grilling: 'off',
    });
  });
});

describe('skills are chosen per folder', () => {
  const briefOf = (projectRoot: string, backend: 'claude' | 'opencode'): WorkerBrief => ({
    role: 'task',
    model: backend === 'claude' ? 'claude-sonnet-5' : 'opencode-go/glm-5.3',
    profile: { name: backend, backend, models: [] },
    brief: 'test brief',
    guideCliBin: process.execPath,
    nodeBin: process.execPath,
    projectRoot,
    idleMs: 30_000,
  });
  /** What a claude worker in `root` is told to switch off. */
  const claudeOff = (root: string) => {
    const { args } = workerCommand(briefOf(root, 'claude'));
    return JSON.parse(args[args.indexOf('--settings') + 1]).skillOverrides ?? {};
  };
  /** What an opencode worker in `root` is denied. */
  const opencodeOff = (root: string) =>
    JSON.parse(workerCommand(briefOf(root, 'opencode')).env.OPENCODE_CONFIG_CONTENT).permission.skill;

  it("gives each folder's worker only its own folder's selection", () => {
    const a = mkdtempSync(join(tmpdir(), 'folder-a-'));
    const b = mkdtempSync(join(tmpdir(), 'folder-b-'));
    setAgentChoice({ skillsOff: { [a]: ['grilling'], [b]: ['tdd', 'dataviz'] }, pluginsOn: [] });
    expect(claudeOff(a)).toEqual({ grilling: 'off' });
    expect(claudeOff(b)).toEqual({ tdd: 'off', dataviz: 'off' });
    expect(opencodeOff(a)).toEqual({ '*': 'deny' });
    expect(opencodeOff(b)).toEqual({ '*': 'deny' });
  });

  it("lists a claude worker's skills name-only and denies an opencode worker's every skill", () => {
    const a = mkdtempSync(join(tmpdir(), 'folder-a-'));
    setKnownSkills(a, ['dataviz', 'grilling']);
    setAgentChoice({ skillsOff: { [a]: ['grilling'] }, pluginsOn: [] });
    expect(claudeOff(a)).toEqual({ dataviz: 'name-only', grilling: 'off' });
    expect(opencodeOff(a)).toEqual({ '*': 'deny' });
  });

  it('gives every skill to a worker in a folder nobody chose for', () => {
    const a = mkdtempSync(join(tmpdir(), 'folder-a-'));
    const other = mkdtempSync(join(tmpdir(), 'folder-other-'));
    setAgentChoice({ skillsOff: { [a]: ['grilling'] }, pluginsOn: [] });
    expect(claudeOff(other)).toEqual({});
  });

  it('follows the deepest chosen folder when one folder sits inside another', () => {
    const outer = mkdtempSync(join(tmpdir(), 'outer-'));
    const inner = join(outer, 'inner');
    mkdirSync(inner);
    setAgentChoice({ skillsOff: { [outer]: ['grilling'], [inner]: ['tdd'] }, pluginsOn: [] });
    expect(claudeOff(inner)).toEqual({ tdd: 'off' });
    expect(claudeOff(join(outer, 'src'))).toEqual({ grilling: 'off' });
  });
});

describe('skill and plugin discovery', () => {
  it('reads skills a level deep, by frontmatter name, with the author they name', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'skills-'));
    skill(dir, 'one', 'name: one\ndescription: "does one"\nmetadata:\n  author: vercel');
    skill(join(dir, 'synced', 'x'), 'two', 'description: does two');
    expect((await skillsIn(dir)).sort((a, b) => a.name.localeCompare(b.name))).toEqual([
      { name: 'one', description: 'does one', author: 'vercel', location: join(dir, 'one', 'SKILL.md') },
      { name: 'two', description: 'does two', location: join(dir, 'synced', 'x', 'two', 'SKILL.md') },
    ]);
  });

  it('merges one skill found by two agents', () => {
    expect(
      mergeSkills([
        ['claude', [{ name: 's', description: '' }]],
        ['opencode', [{ name: 's', description: 'd' }]],
      ]),
    ).toEqual([
      { name: 's', description: 'd', from: ['claude', 'opencode'], author: '', scope: 'global', origins: [], accounts: [] },
    ]);
  });

  it("lists what each claude account's workers see, labelled by where it comes from", async () => {
    const root = mkdtempSync(join(tmpdir(), 'proj-'));
    const cfg = mkdtempSync(join(tmpdir(), 'cfg-'));
    skill(join(root, '.claude', 'skills'), 'own', 'name: own');
    skill(join(cfg, 'skills'), 'mine', 'name: mine');
    skill(join(cfg, 'skills', 'synced', 'bucket'), 'pdf', 'name: pdf');
    const probed: string[] = [];
    const probe = async (_bin: string, dir: string) => {
      probed.push(dir);
      return ['own', 'mine', 'anthropic-skills:pdf', 'dataviz', 'plug:s'];
    };
    const profiles = [
      { name: 'work', backend: 'claude' as const, models: [], configDir: cfg },
      { name: 'oc', backend: 'opencode' as const, models: [] },
    ];
    const skills = await claudeSkills('claude', root, profiles, probe);
    expect(skills.map(s => [s.name, s.origin, s.accounts])).toEqual([
      ['own', 'project', ['work']],
      ['mine', 'account', ['work']],
      ['anthropic-skills:pdf', 'claude.ai', ['work']],
      ['dataviz', 'built-in', ['work']],
    ]);
    expect(skills.every(s => !s.location?.startsWith(join(homedir(), '.claude')))).toBe(true);
    expect(probed).toEqual([cfg]);
  });

  it('takes skill names the init event leaves out from the skill_listing attachment', () => {
    const out = `${JSON.stringify({ type: 'system', subtype: 'init', skills: ['batch', 'dataviz'] })}\n[error]`;
    const transcript = [
      JSON.stringify({ type: 'user' }),
      JSON.stringify({
        type: 'attachment',
        attachment: {
          type: 'skill_listing',
          names: ['dataviz', 'keybindings-help', 'init', 'security-review'],
          content: '- dataviz: charts',
        },
      }),
    ].join('\n');
    const names = probedSkillNames(out, transcript);
    expect(names).toEqual(['batch', 'dataviz', 'keybindings-help', 'init', 'security-review']);
    expect(probedSkillNames(out, '')).toEqual(['batch', 'dataviz']);
    expect(probedSkillNames('', transcript)).toEqual(['dataviz', 'keybindings-help', 'init', 'security-review']);
  });

  it("marks the folder's own skills workspace, and fills authors the skill-lock file knows", () => {
    const home = mkdtempSync(join(tmpdir(), 'home-'));
    mkdirSync(join(home, '.agents'));
    writeFileSync(
      join(home, '.agents', '.skill-lock.json'),
      JSON.stringify({ skills: { tdd: { source: 'mattpocock/skills' }, own: { source: 'someone/else' } } }),
    );
    const skills = mergeSkills(
      [
        [
          'claude',
          [
            { name: 'own', description: '', location: '/work/app/.claude/skills/own/SKILL.md', author: 'team' },
            { name: 'tdd', description: '', location: '/home/u/.claude/skills/tdd/SKILL.md' },
            { name: 'morning', description: '', location: '/work/app-other/.claude/skills/morning/SKILL.md' },
          ],
        ],
      ],
      '/work/app',
      lockAuthors(home),
    );
    expect(skills.map(s => [s.name, s.scope, s.author])).toEqual([
      ['morning', 'global', ''],
      ['own', 'workspace', 'team'],
      ['tdd', 'global', 'mattpocock'],
    ]);
  });

  it('lists user plugins and this project\'s, with skills and hooks, never the old tracker plugin', async () => {
    const home = mkdtempSync(join(tmpdir(), 'claude-'));
    const install = (name: string, manifest: object) => {
      const path = join(home, 'cache', name);
      mkdirSync(join(path, '.claude-plugin'), { recursive: true });
      writeFileSync(join(path, '.claude-plugin', 'plugin.json'), JSON.stringify(manifest));
      skill(join(path, 'skills'), `${name}-skill`, `name: ${name}-skill`);
      return path;
    };
    mkdirSync(join(home, 'plugins'));
    writeFileSync(
      join(home, 'plugins', 'installed_plugins.json'),
      JSON.stringify({
        plugins: {
          'hooky@m': [{ scope: 'user', installPath: install('hooky', { description: 'h', hooks: {} }) }],
          'here@m': [{ scope: 'project', projectPath: '/p', installPath: install('here', {}) }],
          'there@m': [{ scope: 'project', projectPath: '/q', installPath: install('there', {}) }],
          'progress-guide@m': [{ scope: 'user', installPath: install('pg', {}) }],
        },
      }),
    );
    expect(await scanPlugins('/p/sub', home)).toEqual([
      { id: 'here@m', description: '', skills: ['here-skill'], hooks: false },
      { id: 'hooky@m', description: 'h', skills: ['hooky-skill'], hooks: true },
    ]);
  });
});

describe('the host keeps each folder its own skill selection', () => {
  const host = readFileSync(join(__dirname, 'index.ts'), 'utf8');
  const body = (fn: string) => host.slice(host.indexOf(fn), host.indexOf('\n}\n', host.indexOf(fn)));

  it('stores a switch under its folder in the user settings, which outlive a reload', () => {
    expect(body('async function switchSkill')).toContain('byFolder[root]');
    expect(body('async function switchSkill')).toContain(
      ".update('skillsOffByFolder', byFolder, vscode.ConfigurationTarget.Global)",
    );
    expect(body('function loadAgentChoice')).toContain("config.get<Record<string, string[]>>('skillsOffByFolder', {})");
    expect(host).not.toContain("'skillsOff'");
  });

  it("shows the Profiles tab the board's folder and applies the switch to the folder it names", () => {
    expect(host).toContain('agentExtras: agentExtrasFor(projectRootDir()),');
    expect(host).toContain('await switchSkill(msg.root, msg.name, msg.on);');
  });
});
