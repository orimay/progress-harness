import type { Surreal } from 'surrealdb';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ArgvKind } from './argv.ts';
import { createMemDb } from './db/engine.ts';
import { insertTask } from './db/tasks.ts';
import { shortId } from './display.ts';
import { runStep } from './step.ts';

/** The `skills` page, driven the way the host and a lane call it. */
async function step(db: Surreal, payload: unknown): Promise<{ code: number; out: string }> {
  const lines: string[] = [];
  const log = vi.spyOn(console, 'log').mockImplementation((...args: unknown[]) => {
    lines.push(args.map(a => String(a)).join(' '));
  });
  const code = await runStep(db, JSON.stringify(payload), ArgvKind.requests);
  log.mockRestore();
  return { code, out: lines.join('\n') };
}

const CATALOG = [
  { name: 'dataviz', hash: 'h1', description: 'Charts, graphs, dashboards.', location: '/s/dataviz/SKILL.md' },
  { name: 'anthropic-skills:pptx', hash: 'h2', description: 'Slide decks and .pptx files.' },
  { name: 'anthropic-skills:xlsx', hash: 'h3', description: 'Spreadsheets.' },
  { name: 'code-review', hash: 'h4', description: 'Review the current diff for bugs.' },
];

async function seed(db: Surreal): Promise<void> {
  await step(db, { page: 'skills', catalog: CATALOG });
  await step(db, {
    page: 'skills',
    tagged: {
      dataviz: { tags: ['make-chart'] },
      'anthropic-skills:pptx': { tags: ['office-file', 'make-slides'] },
      'anthropic-skills:xlsx': { tags: ['office-file'] },
      'code-review': { tags: ['review-code'] },
    },
    meanings: {
      'make-chart': 'draw chart or dashboard',
      'office-file': 'read or write office documents',
      'make-slides': 'build a slide deck',
      'review-code': 'review a diff',
    },
  });
}

describe('skills page', () => {
  let db: Surreal;
  beforeEach(async () => {
    ({ db } = await createMemDb());
  });
  afterEach(async () => {
    await db.close();
  });

  it('answers the host which skills need tags: new and changed ones, never unchanged ones', async () => {
    const first = await step(db, { page: 'skills', catalog: CATALOG });
    expect(JSON.parse(first.out).untagged).toEqual(CATALOG.map(s => s.name));
    await seed(db);
    const same = await step(db, { page: 'skills', catalog: CATALOG });
    expect(JSON.parse(same.out)).toEqual({
      untagged: [],
      tags: {
        'make-chart': 'draw chart or dashboard',
        'office-file': 'read or write office documents',
        'make-slides': 'build a slide deck',
        'review-code': 'review a diff',
      },
    });
    const changed = CATALOG.map(s => (s.name === 'dataviz' ? { ...s, hash: 'h1b' } : s));
    expect(JSON.parse((await step(db, { page: 'skills', catalog: changed })).out).untagged).toEqual(['dataviz']);
  });

  it('drops a skill no longer offered', async () => {
    await seed(db);
    await step(db, { page: 'skills', catalog: CATALOG.slice(1) });
    expect((await step(db, { page: 'skills', all: true })).out).not.toContain('dataviz');
  });

  it('prints one tag line with every tag and its skills, narrowed to the lane with "only"', async () => {
    await seed(db);
    const { out } = await step(db, { page: 'skills', only: ['dataviz', 'anthropic-skills:pptx'] });
    expect(out).toContain('  make-chart: dataviz · make-slides: anthropic-skills:pptx · office-file: anthropic-skills:pptx\n');
    expect(out).toContain(`guide step '{"page":"skills","tags":["<tag>"]}'`);
  });

  it('returns the union of skills under any listed tag, each once, with description and path', async () => {
    await seed(db);
    const { out } = await step(db, { page: 'skills', tags: ['office-file', 'make-slides', 'make-chart'] });
    expect(out).toContain('3 skill(s):');
    expect(out.match(/- anthropic-skills:pptx/g)).toHaveLength(1);
    expect(out).toContain('Spreadsheets.');
    expect(out).toContain('SKILL.md: /s/dataviz/SKILL.md');
    expect(out).not.toContain('code-review');
  });

  it('falls back to substring match over tag names for an unknown tag', async () => {
    await seed(db);
    const { out } = await step(db, { page: 'skills', tags: ['chart'] });
    expect(out).toContain('No tag "chart" — matched make-chart.');
    expect(out).toContain('- dataviz');
  });

  it('names the nearest tags when an unknown tag matches none', async () => {
    await seed(db);
    const { out } = await step(db, { page: 'skills', tags: ['revew'] });
    expect(out).toMatch(/No tag "revew"\. Nearest: review-code/);
    expect(out).toContain('No skills.');
  });

  it('finds skills by words over names and descriptions', async () => {
    await seed(db);
    const { out } = await step(db, { page: 'skills', search: 'diff bugs' });
    expect(out).toContain('1 skill(s) match "diff bugs":');
    expect(out).toContain('- code-review');
  });

  it('prints every description with "all"', async () => {
    await seed(db);
    const { out } = await step(db, { page: 'skills', all: true });
    expect(out).toContain('4 skill(s):');
    for (const s of CATALOG) expect(out).toContain(s.description);
  });

  it('keeps a stored description when the host sends none for an unchanged skill', async () => {
    await step(db, { page: 'skills', catalog: [{ name: 'init', hash: 'v1:init', description: '' }] });
    await step(db, {
      page: 'skills',
      tagged: { init: { tags: ['project-setup'], description: 'Write CLAUDE.md.' } },
      meanings: { 'project-setup': 'set a project up' },
    });
    await step(db, { page: 'skills', catalog: [{ name: 'init', hash: 'v1:init', description: '' }] });
    expect((await step(db, { page: 'skills', all: true })).out).toContain('Write CLAUDE.md.');
  });
});

describe('tagging task', () => {
  let db: Surreal;
  beforeEach(async () => {
    ({ db } = await createMemDb());
  });
  afterEach(async () => {
    await db.close();
  });

  // Audit 6guqongt, 2026-10-22: in another project the tagging task sat unranked behind the
  // UI tasks that needed its skills; 64 of 67 briefs listed focus-design-system as untagged.
  it('ranks the tagging task first, and ranks an open one filed before this rule', async () => {
    const ui = await insertTask(db, { title: 'ui work', summary: 'ui work', verify: 'done', state: 'open' }, { embedding: new Array<number>(384).fill(0) });
    await step(db, { page: 'prioritize', task: shortId(ui.id) });
    await step(db, { page: 'skills', catalog: CATALOG });
    const { task } = JSON.parse((await step(db, { page: 'skills', fileTagTask: true })).out) as { task: string };
    expect((await step(db, { page: "next" })).out).toContain(task);

    await db.query('UPDATE task SET priority = NONE WHERE id != $ui', { ui: ui.id });
    await step(db, { page: 'skills', fileTagTask: true });
    expect((await step(db, { page: "next" })).out).toContain(task);
  });
});
