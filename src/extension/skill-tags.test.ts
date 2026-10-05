import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Surreal } from 'surrealdb';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ArgvKind } from '../tracker/argv.ts';
import { createMemDb } from '../tracker/db/engine.ts';
import { runStep } from '../tracker/step.ts';
import { parseSkillListing, TAG_BATCH, type TagDeps, type TagSkill, tagSkills } from './skill-tags.ts';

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
  let prompts: string[];
  let deps: TagDeps;
  beforeEach(async () => {
    ({ db } = await createMemDb());
    prompts = [];
    deps = {
      step: payload => step(db, payload),
      ask: async prompt => {
        prompts.push(prompt);
        const names = [...prompt.matchAll(/^<skill name="(.+)">$/gm)].map(m => m[1]);
        return JSON.stringify({
          skills: Object.fromEntries(names.map(n => [n, [`tag-${n}`]])),
          newTags: Object.fromEntries(names.map(n => [`tag-${n}`, `work with ${n}`])),
        });
      },
      describe: async names => Object.fromEntries(names.map(n => [n, `built-in ${n} does things`])),
      cliVersion: '2.1.289',
    };
  });
  afterEach(async () => {
    await db.close();
  });

  it('tags new skills in one call per batch with the approved prompt, and stores tags and meanings', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'tag-'));
    const skills: TagSkill[] = [
      { name: 'dataviz', description: 'charts', location: skillFile(dir, 'dataviz', 'charts') },
      { name: 'init', description: '' },
    ];
    expect(await tagSkills(skills, deps)).toBe(2);
    expect(prompts).toHaveLength(1);
    expect(prompts[0]).toContain('Tag = what worker DOING when skill help.');
    expect(prompts[0]).toContain('Tag must be word worker think of BEFORE knowing skill exist.');
    expect(prompts[0]).toContain('description: built-in init does things');
    const all = await step(db, { page: 'skills', all: true });
    expect(all).toContain('- dataviz [tag-dataviz]');
    expect(all).toContain('built-in init does things');
    expect(await step(db, { page: 'skills', tags: ['tag-init'] })).toContain('tag-init: work with init');
  });

  it('makes no call for unchanged skills, and re-tags one whose SKILL.md changed', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'tag-'));
    const a = skillFile(dir, 'a', 'one');
    const skills: TagSkill[] = [
      { name: 'a', description: 'one', location: a },
      { name: 'b', description: 'two', location: skillFile(dir, 'b', 'two') },
    ];
    await tagSkills(skills, deps);
    prompts = [];
    expect(await tagSkills(skills, deps)).toBe(0);
    expect(prompts).toHaveLength(0);
    writeFileSync(a, '---\nname: a\ndescription: one, rewritten\n---\nnew body');
    expect(await tagSkills(skills, deps)).toBe(1);
    expect(prompts).toHaveLength(1);
    expect(prompts[0]).toContain('<skill name="a">');
    expect(prompts[0]).not.toContain('<skill name="b">');
  });

  it('re-tags a built-in when the CLI version changes', async () => {
    const skills: TagSkill[] = [{ name: 'init', description: '' }];
    await tagSkills(skills, deps);
    prompts = [];
    await tagSkills(skills, deps);
    expect(prompts).toHaveLength(0);
    await tagSkills(skills, { ...deps, cliVersion: '2.1.290' });
    expect(prompts).toHaveLength(1);
  });

  it(`splits more than ${TAG_BATCH} untagged skills into one call per batch`, async () => {
    const skills = Array.from({ length: TAG_BATCH + 1 }, (_, i) => ({ name: `s${i}`, description: `skill ${i}` }));
    expect(await tagSkills(skills, deps)).toBe(TAG_BATCH + 1);
    expect(prompts).toHaveLength(2);
  });

  it('leaves a batch untagged when the answer cannot be read, and tries it again next sync', async () => {
    const skills: TagSkill[] = [{ name: 'x', description: 'x does' }];
    expect(await tagSkills(skills, { ...deps, ask: async () => 'no json here' })).toBe(0);
    expect(await tagSkills(skills, deps)).toBe(1);
  });

  it('maps a key written without its prefix back to the skill, and keeps an empty answer from re-tagging', async () => {
    const skills: TagSkill[] = [
      { name: 'anthropic-skills:docs', description: 'docs' },
      { name: 'doctor', description: '' },
    ];
    const ask = async () => JSON.stringify({ skills: { docs: ['write-doc'], doctor: [] }, newTags: {} });
    expect(await tagSkills(skills, { ...deps, ask })).toBe(2);
    expect(await step(db, { page: 'skills' })).toContain('write-doc: anthropic-skills:docs · untagged: doctor');
    prompts = [];
    expect(await tagSkills(skills, deps)).toBe(0);
    expect(prompts).toHaveLength(0);
  });

  it("tags a built-in the CLI's listing does not describe user-only, with no call for it", async () => {
    const skills: TagSkill[] = [
      { name: 'init', description: '' },
      { name: 'doctor', description: '' },
    ];
    const describe = async () => ({ init: 'Write CLAUDE.md.' });
    expect(await tagSkills(skills, { ...deps, describe })).toBe(2);
    expect(prompts).toHaveLength(1);
    expect(prompts[0]).toContain('<skill name="init">');
    expect(prompts[0]).not.toContain('<skill name="doctor">');
    expect(await step(db, { page: 'skills', tags: ['user-only'] })).toContain('- doctor [user-only]');
  });

  it('reads built-in descriptions from a skill_listing attachment', () => {
    const content = '- init: Initialize a new CLAUDE.md\n- anthropic-skills:pdf: PDF work: read, merge\n- other: x';
    expect(parseSkillListing(content, ['init', 'anthropic-skills:pdf'])).toEqual({
      init: 'Initialize a new CLAUDE.md',
      'anthropic-skills:pdf': 'PDF work: read, merge',
    });
  });
});
