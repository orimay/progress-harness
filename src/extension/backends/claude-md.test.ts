import { mkdirSync, mkdtempSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { claudeMdText } from './claude-md.ts';
import { setAgentChoice } from '../plugins.ts';
import { claudeBackend } from './claude.ts';

/**
 * THE CLAUDE.md TEXT A WORKER IS SENT IS THE ONE THE CLI WOULD HAVE LOADED. The expected text below
 * is what claude 2.1.286 put in its first request for this same tree (captured 2026-10-02 through a
 * local ANTHROPIC_BASE_URL), with one rule per directory so readdir order cannot vary it.
 */

function tree(files: Record<string, string>): string {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'ph-claude-md-')));
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), text);
  }
  return root;
}

const LABEL = {
  user: "user's private global instructions for all projects",
  project: 'project instructions, checked into the codebase',
  local: "user's private project instructions, not checked in",
};

const block = (path: string, label: string, text: string): string =>
  `Contents of ${path} (${label}):\n\n${text}`;

describe('claudeMdText', () => {
  it('finds the files the CLI loads, in its order, with its imports', () => {
    const root = tree({
      'cfg/CLAUDE.md': 'CFG-MAIN @./cimp.md @~/imp.md\n',
      'cfg/cimp.md': 'CFG-IMP\n',
      'cfg/rules/deep/c.md': 'CFG-RULE\n',
      'home/imp.md': 'HOME-IMP\n',
      'home/CLAUDE.md': 'HOME-ROOT\n',
      'home/.claude/CLAUDE.md': 'HOME-DOTCLAUDE\n',
      'home/.claude/rules/a.md': 'HOME-RULE-A\n',
      'home/w/CLAUDE.md':
        'W-MAIN x <!-- inline --> y\n<!--\nmulti\n-->\n```\n<!-- fenced -->\n```\nend\n\n\n',
      'home/w/CLAUDE.local.md': 'W-LOCAL\n',
      'home/w/.claude/rules/b.md': '---\ndescription: hi\n---\nW-RULE-PLAIN\n',
      'home/w/.claude/rules/p/p.md': '---\npaths:\n  - "**/*.ts"\n---\nW-RULE-PATHS\n',
      'home/w/.claude/rules/t/t.txt': 'W-RULE-TXT\n',
      'home/w/proj/CLAUDE.md': 'P-MAIN see @docs/x.md\n',
      'home/w/proj/.claude/CLAUDE.md': '\n\n',
      'home/w/proj/docs/x.md': 'DOCS-X\n',
      'home/w/proj/sub/CLAUDE.md':
        'SUB-MAIN @../docs/x.md @inner.md `@code.md`\n```\n@fence.md\n```\n@missing.md\n',
      'home/w/proj/sub/inner.md': 'INNER @inner2.md\n',
      'home/w/proj/sub/inner2.md': 'INNER2\n',
      'home/w/proj/sub/code.md': 'CODE\n',
      'home/w/proj/sub/fence.md': 'FENCE\n',
      'home/w/proj/sub/.claude/CLAUDE.md': 'SUB-DOTCLAUDE @../ch1.md\n',
      'home/w/proj/sub/ch1.md': 'CH1 @ch2.md\n',
      'home/w/proj/sub/ch2.md': 'CH2 @ch3.md\n',
      'home/w/proj/sub/ch3.md': 'CH3 @ch4.md\n',
      'home/w/proj/sub/ch4.md': 'CH4 @ch5.md\n',
      'home/w/proj/sub/ch5.md': 'CH5\n',
      'home/w/proj/sub/.claude/rules/r.md': 'SUBRULE @../../inner.md\n',
    });
    const sub = join(root, 'home/w/proj/sub');
    const text = claudeMdText(sub, join(root, 'cfg'), join(root, 'home'), join(root, 'managed'));

    const p = (rel: string): string => join(root, rel);
    expect(text).toBe(
      [
        'Codebase and user instructions are shown below. Be sure to adhere to these instructions. IMPORTANT: These instructions OVERRIDE any default behavior and you MUST follow them exactly as written.',
        block(p('cfg/CLAUDE.md'), LABEL.user, 'CFG-MAIN @./cimp.md @~/imp.md'),
        block(p('cfg/cimp.md'), LABEL.user, 'CFG-IMP'),
        block(p('home/imp.md'), LABEL.user, 'HOME-IMP'),
        block(p('cfg/rules/deep/c.md'), LABEL.user, 'CFG-RULE'),
        block(p('home/CLAUDE.md'), LABEL.project, 'HOME-ROOT'),
        block(p('home/.claude/CLAUDE.md'), LABEL.project, 'HOME-DOTCLAUDE'),
        block(p('home/.claude/rules/a.md'), LABEL.project, 'HOME-RULE-A'),
        block(
          p('home/w/CLAUDE.md'),
          LABEL.project,
          'W-MAIN x <!-- inline --> y\n```\n<!-- fenced -->\n```\nend',
        ),
        block(p('home/w/.claude/rules/b.md'), LABEL.project, 'W-RULE-PLAIN'),
        block(p('home/w/CLAUDE.local.md'), LABEL.local, 'W-LOCAL'),
        block(p('home/w/proj/CLAUDE.md'), LABEL.project, 'P-MAIN see @docs/x.md'),
        block(
          p('home/w/proj/sub/CLAUDE.md'),
          LABEL.project,
          'SUB-MAIN @../docs/x.md @inner.md `@code.md`\n```\n@fence.md\n```\n@missing.md',
        ),
        block(p('home/w/proj/sub/inner.md'), LABEL.project, 'INNER @inner2.md'),
        block(p('home/w/proj/sub/inner2.md'), LABEL.project, 'INNER2'),
        block(p('home/w/proj/sub/.claude/CLAUDE.md'), LABEL.project, 'SUB-DOTCLAUDE @../ch1.md'),
        block(p('home/w/proj/sub/ch1.md'), LABEL.project, 'CH1 @ch2.md'),
        block(p('home/w/proj/sub/ch2.md'), LABEL.project, 'CH2 @ch3.md'),
        block(p('home/w/proj/sub/ch3.md'), LABEL.project, 'CH3 @ch4.md'),
        block(p('home/w/proj/sub/ch4.md'), LABEL.project, 'CH4 @ch5.md'),
        block(p('home/w/proj/sub/.claude/rules/r.md'), LABEL.project, 'SUBRULE @../../inner.md'),
      ].join('\n\n'),
    );
  });

  it('is empty when there is no file to load', () => {
    const root = tree({ 'proj/x.txt': '' });
    expect(claudeMdText(join(root, 'proj'), join(root, 'cfg'), root, join(root, 'managed'))).toBe(
      '',
    );
  });
});

describe('a claude run in a folder', () => {
  it('switches the CLI loading off and sends the files ahead of the brief', () => {
    const root = tree({ 'cfg/CLAUDE.md': 'USER RULE\n', 'proj/CLAUDE.md': 'PROJECT RULE\n' });
    const cwd = join(root, 'proj');
    const { args, env } = claudeBackend.command(
      {
        profile: { name: 'claude:x', backend: 'claude', models: [], configDir: join(root, 'cfg') },
        model: 'm',
        cwd,
        tools: ['Read'],
        slashCommands: true,
        system: 'THE BRIEF',
      },
      'claude',
    );
    expect(env.CLAUDE_CODE_DISABLE_CLAUDE_MDS).toBe('1');
    const system = args[args.indexOf('--append-system-prompt') + 1];
    expect(system).toBe(`${claudeMdText(cwd, join(root, 'cfg'))}\n\nTHE BRIEF`);
    expect(system).toContain('USER RULE');
    expect(system).toContain('PROJECT RULE');
  });
});

describe('a claude run', () => {
  it('asks for the 5-minute prompt cache', () => {
    const { env } = claudeBackend.command(
      {
        profile: { name: 'claude:x', backend: 'claude', models: [] },
        model: 'm',
        tools: ['Read'],
        slashCommands: true,
      },
      'claude',
    );
    expect(env.CLAUDE_CODE_PROMPT_CACHE_TTL).toBe('5m');
  });

  it('caps a Bash call below the 5-minute cache life', () => {
    const { env } = claudeBackend.command(
      {
        profile: { name: 'claude:x', backend: 'claude', models: [] },
        model: 'm',
        tools: ['Bash'],
        slashCommands: true,
      },
      'claude',
    );
    const max = Number(env.BASH_MAX_TIMEOUT_MS);
    expect(max).toBeGreaterThanOrEqual(240_000);
    expect(max).toBeLessThan(300_000);
  });

  it('switches off the memory section and git status in the first message', () => {
    const { env } = claudeBackend.command(
      {
        profile: { name: 'claude:x', backend: 'claude', models: [] },
        model: 'm',
        tools: ['Read'],
        slashCommands: true,
      },
      'claude',
    );
    expect(env.CLAUDE_CODE_DISABLE_AUTO_MEMORY).toBe('1');
    expect(env.CLAUDE_CODE_DISABLE_GIT_INSTRUCTIONS).toBe('1');
  });
});

describe('a worker', () => {
  const files = {
    'cfg/rules/local-only.md': 'LOCAL-ONLY\n',
    'cfg/rules/other.md': 'OTHER-RULE\n',
    'home/.claude/rules/local-only.md': 'HOME-LOCAL-ONLY\n',
    'home/.claude/rules/mine.md': 'HOME-RULE\n',
    'home/w/CLAUDE.md': 'W-MAIN @./w-imp.md\n',
    'home/w/w-imp.md': 'W-IMP\n',
  };
  const text = (excludes?: string[]): string => {
    const root = tree(files);
    return claudeMdText(join(root, 'home', 'w'), join(root, 'cfg'), join(root, 'home'), join(root, 'm'), excludes);
  };

  it('is sent every rule when nothing is excluded', () => {
    const all = text();
    for (const word of ['LOCAL-ONLY', 'HOME-LOCAL-ONLY', 'OTHER-RULE', 'HOME-RULE', 'W-MAIN', 'W-IMP']) {
      expect(all).toContain(word);
    }
  });

  it('is not sent a rule file the user excluded, wherever it is found', () => {
    const cut = text(['**/rules/local-only.md']);
    expect(cut).not.toContain('LOCAL-ONLY');
    expect(cut).not.toContain('local-only.md');
    expect(cut).toContain('OTHER-RULE');
    expect(cut).toContain('HOME-RULE');
    expect(cut).toContain('W-MAIN');
  });

  it('matches a pattern against the whole absolute path, not the file name', () => {
    expect(text(['local-only.md'])).toContain('LOCAL-ONLY');
    expect(text(['*/local-only.md'])).toContain('LOCAL-ONLY');
  });

  it('can exclude a CLAUDE.md or an import, and one star stays inside one directory', () => {
    const cut = text(['**/w/*.md']);
    expect(cut).not.toContain('W-MAIN');
    expect(cut).not.toContain('W-IMP');
    expect(cut).toContain('HOME-RULE');
  });

  it('gets the exclusion set on the harness through its spawn command', () => {
    const root = tree(files);
    const run = {
      profile: { name: 'claude:x', backend: 'claude' as const, models: [], configDir: join(root, 'cfg') },
      model: 'm',
      tools: ['Read'],
      slashCommands: true,
      cwd: join(root, 'home', 'w'),
    };
    const system = (): string => {
      const { args } = claudeBackend.command(run, 'claude');
      return args[args.indexOf('--append-system-prompt') + 1];
    };
    try {
      setAgentChoice({ skillsOff: {}, pluginsOn: [], claudeMdExcludes: ['**/cfg/rules/local-only.md'] });
      expect(system()).not.toContain('\n\nLOCAL-ONLY');
      expect(system()).toContain('HOME-LOCAL-ONLY');
      expect(system()).toContain('OTHER-RULE');
      setAgentChoice({ skillsOff: {}, pluginsOn: [], claudeMdExcludes: [] });
      expect(system()).toContain('\n\nLOCAL-ONLY');
    } finally {
      setAgentChoice({ skillsOff: {}, pluginsOn: [], claudeMdExcludes: [] });
    }
  });
});
