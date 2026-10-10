import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Surreal } from 'surrealdb';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ArgvKind } from '../tracker/argv.ts';
import { createMemDb } from '../tracker/db/engine.ts';
import { runStep } from '../tracker/step.ts';
import { parseSkillListing, syncSkillCatalog, type TagDeps, type TagSkill } from './skill-tags.ts';

async function step(db: Surreal, payload: unknown): Promise<string> {
  const lines: string[] = [];
  const log = vi.spyOn(console, 'log').mockImplementation((...args: unknown[]) => {
    lines.push(args.map(a => String(a)).join(' '));
  });
  await runStep(db, JSON.stringify(payload), ArgvKind.requests);
  log.mockRestore();
  return lines.join('\n');
}

function skillFile(dir: string, name: string, body: string): string {
  mkdirSync(join(dir, name), { recursive: true });
  const file = join(dir, name, 'SKILL.md');
  writeFileSync(file, `---\nname: ${name}\ndescription: ${body}\n---\n${body}`);
  return file;
}

describe('skill tagging', () => {
  let db: Surreal;
  let described: string[][];
  let deps: TagDeps;
  beforeEach(async () => {
    ({ db } = await createMemDb());
    described = [];
    deps = {
      step: payload => step(db, payload),
      describe: async names => {
        described.push(names);
        return Object.fromEntries(names.map(n => [n, `built-in ${n} does things`]));
      },
      cliVersion: '2.1.289',
    };
  });
  afterEach(async () => {
    await db.close();
  });

  const tagAll = async () => {
    const view = await step(db, { page: 'skills', untagged: true });
    const names = [...view.matchAll(/^- (\S+)$/gm)].map(m => m[1]!);
    await step(db, {
      page: 'skills',
      tagged: Object.fromEntries(names.map(n => [n, { tags: [`tag-${n}`] }])),
      meanings: Object.fromEntries(names.map(n => [`tag-${n}`, `work with ${n}`])),
    });
    return names;
  };

  it('files one tagging task for untagged skills, never a second while it is open, and makes no model call', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'tag-'));
    const skills: TagSkill[] = [
      { name: 'dataviz', description: 'charts', location: skillFile(dir, 'dataviz', 'charts') },
      { name: 'init', description: '' },
    ];
    const task = await syncSkillCatalog(skills, deps);
    expect(task).toMatch(/\w+/);
    expect(await step(db, { page: 'show', task })).toContain('Tag 2 new or changed skill(s) so lanes find them');
    expect(await syncSkillCatalog(skills, deps)).toBe(task);
    const view = await step(db, { page: 'skills', untagged: true });
    expect(view).toContain('One tag = one kind of work.');
    expect(view).toContain('built-in init does things');
    expect(view).toContain(`SKILL.md: ${join(dir, 'dataviz', 'SKILL.md')}`);
    expect(await tagAll()).toEqual(['dataviz', 'init']);
    expect(await step(db, { page: 'skills', untagged: true })).toContain('No untagged skills.');
    expect(await step(db, { page: 'skills', tags: ['tag-init'] })).toContain('tag-init: work with init');
  });

  it('files no task when nothing is untagged, and asks again for a skill whose SKILL.md changed', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'tag-'));
    const a = skillFile(dir, 'a', 'one');
    const skills: TagSkill[] = [
      { name: 'a', description: 'one', location: a },
      { name: 'b', description: 'two', location: skillFile(dir, 'b', 'two') },
    ];
    await syncSkillCatalog(skills, deps);
    await tagAll();
    expect(await syncSkillCatalog(skills, deps)).toBeNull();
    writeFileSync(a, '---\nname: a\ndescription: one, rewritten\n---\nnew body');
    const second = await syncSkillCatalog(skills, deps);
    expect(second).not.toBeNull();
    const view = await step(db, { page: 'skills', untagged: true });
    expect(view).toContain('1 untagged skill(s):');
    expect(view).toContain('- a\n');
  });

  it('asks again for a built-in when the CLI version changes', async () => {
    const skills: TagSkill[] = [{ name: 'init', description: '' }];
    await syncSkillCatalog(skills, deps);
    await tagAll();
    await syncSkillCatalog(skills, deps);
    expect(described).toHaveLength(1);
    await syncSkillCatalog(skills, { ...deps, cliVersion: '2.1.290' });
    expect(described).toHaveLength(2);
    expect(await step(db, { page: 'skills', untagged: true })).toContain('- init');
  });

  it("hides a built-in the CLI's listing does not describe, with no tag and no tagging", async () => {
    const skills: TagSkill[] = [
      { name: 'init', description: '' },
      { name: 'doctor', description: '' },
    ];
    await syncSkillCatalog(skills, { ...deps, describe: async () => ({ init: 'Write CLAUDE.md.' }) });
    expect(await step(db, { page: 'skills', untagged: true })).not.toContain('doctor');
    await tagAll();
    for (const read of [{}, { all: true }, { search: 'doctor' }, { tags: ['user-only'] }]) {
      expect(await step(db, { page: 'skills', ...read })).not.toMatch(/- doctor|doctor,|: doctor|user-only:/);
    }
  });

  it('files the tagging task with no claude to describe built-ins', async () => {
    const { describe: _, ...noClaude } = deps;
    expect(await syncSkillCatalog([{ name: 'x', description: 'x does' }], noClaude)).toMatch(/\w+/);
  });

  it('reads built-in descriptions from a skill_listing attachment', () => {
    const content = '- init: Initialize a new CLAUDE.md\n- anthropic-skills:pdf: PDF work: read, merge\n- other: x';
    expect(parseSkillListing(content, ['init', 'anthropic-skills:pdf'])).toEqual({
      init: 'Initialize a new CLAUDE.md',
      'anthropic-skills:pdf': 'PDF work: read, merge',
    });
  });
});
