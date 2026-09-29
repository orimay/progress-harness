import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { mergeSkills, scanPlugins, skillsIn } from './agent-extras.ts';
import { agentSettingsArgs, opencodeSpawnEnv, setAgentChoice } from './plugins.ts';

function skill(dir: string, folder: string, front: string): void {
  mkdirSync(join(dir, folder), { recursive: true });
  writeFileSync(join(dir, folder, 'SKILL.md'), `---\n${front}\n---\nbody`);
}

afterEach(() => setAgentChoice({ skillsOff: [], pluginsOn: [] }));

describe('skill and plugin choice', () => {
  it('hides chosen-off skills and switches on only chosen plugins, for claude', () => {
    const root = mkdtempSync(join(tmpdir(), 'extras-'));
    mkdirSync(join(root, '.claude'));
    writeFileSync(join(root, '.claude', 'settings.json'), JSON.stringify({ enabledPlugins: { 'a@m': true } }));
    setAgentChoice({ skillsOff: ['grilling'], pluginsOn: ['b@m', 'progress-guide@x'] });
    const settings = JSON.parse(agentSettingsArgs(root, { hooks: {} })[1]);
    expect(settings.enabledPlugins).toMatchObject({ 'a@m': false, 'b@m': true });
    expect(settings.enabledPlugins).not.toHaveProperty('progress-guide@x');
    expect(settings.skillOverrides).toEqual({ grilling: 'off' });
    expect(settings.hooks).toEqual({});
  });

  it('denies chosen-off skills for opencode, and says nothing when none are', () => {
    expect(opencodeSpawnEnv()).toEqual({});
    setAgentChoice({ skillsOff: ['grilling'], pluginsOn: [] });
    expect(JSON.parse(opencodeSpawnEnv().OPENCODE_CONFIG_CONTENT)).toEqual({
      permission: { skill: { grilling: 'deny' } },
    });
  });
});

describe('skill and plugin discovery', () => {
  it('reads skills a level deep, by frontmatter name', () => {
    const dir = mkdtempSync(join(tmpdir(), 'skills-'));
    skill(dir, 'one', 'name: one\ndescription: "does one"');
    skill(join(dir, 'synced', 'x'), 'two', 'description: does two');
    expect(skillsIn(dir).sort((a, b) => a.name.localeCompare(b.name))).toEqual([
      { name: 'one', description: 'does one' },
      { name: 'two', description: 'does two' },
    ]);
  });

  it('merges one skill found by two agents', () => {
    expect(
      mergeSkills([
        ['claude', [{ name: 's', description: '' }]],
        ['opencode', [{ name: 's', description: 'd' }]],
      ]),
    ).toEqual([{ name: 's', description: 'd', from: ['claude', 'opencode'] }]);
  });

  it('lists user plugins and this project\'s, with skills and hooks, never the old tracker plugin', () => {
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
    expect(scanPlugins('/p/sub', home)).toEqual([
      { id: 'here@m', description: '', skills: ['here-skill'], hooks: false },
      { id: 'hooky@m', description: 'h', skills: ['hooky-skill'], hooks: true },
    ]);
  });
});
