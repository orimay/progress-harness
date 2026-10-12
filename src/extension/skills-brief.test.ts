import { chmodSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Surreal } from 'surrealdb';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Profile } from '../shared/protocol.ts';
import { ArgvKind } from '../tracker/argv.ts';
import { createMemDb } from '../tracker/db/engine.ts';
import { runStep } from '../tracker/step.ts';
import { resetAgents } from './agents.ts';
import { type HarnessContext, runWorker } from './harness.ts';

/**
 * A TASK WORKER LEARNS ITS SKILLS FROM ONE TAG LINE. Its CLI lists skills by name only, so the
 * brief carries `tag: names` and the `skills` page call. Spawns a real worker through a stub CLI
 * and reads what it was handed. Under `GUIDE_ENGINE=mem` each tracker call gets a fresh database,
 * so the `skills` page calls are served from one in-memory tracker holding tagged skills.
 */
let db: Surreal;

async function step(payload: unknown): Promise<string> {
  const lines: string[] = [];
  const log = vi.spyOn(console, 'log').mockImplementation((...args: unknown[]) => {
    lines.push(args.map(a => String(a)).join(' '));
  });
  await runStep(db, JSON.stringify(payload), ArgvKind.requests);
  log.mockRestore();
  return lines.join('\n');
}

vi.mock('./guide.ts', async original => {
  const real = await original<typeof import('./guide.ts')>();
  return {
    ...real,
    runGuide: (args: string[], opts?: Parameters<typeof real.runGuide>[1]) =>
      args[0] === 'step' && (JSON.parse(args[1] ?? '{}') as { page?: string }).page === 'skills'
        ? step(JSON.parse(args[1]!))
        : real.runGuide(args, opts),
  };
});

beforeEach(async () => {
  ({ db } = await createMemDb());
  await step({
    page: 'skills',
    catalog: [
      { name: 'dataviz', hash: 'a', description: 'charts' },
      { name: 'anthropic-skills:pdf', hash: 'b', description: 'pdf files' },
    ],
  });
  await step({
    page: 'skills',
    tagged: { dataviz: { tags: ['make-chart'] }, 'anthropic-skills:pdf': { tags: ['office-file'] } },
    meanings: { 'make-chart': 'draw a chart', 'office-file': 'read or write office documents' },
  });
});

const claude: Profile = { name: 'claude:default', backend: 'claude', models: [] };

function recordingCli(): { dir: string; out: string } {
  const dir = mkdtempSync(join(tmpdir(), 'ph-skills-bin-'));
  const out = join(dir, 'seen.json');
  writeFileSync(
    join(dir, 'claude'),
    [
      `#!${process.execPath}`,
      `const stdin = require('fs').readFileSync(0, 'utf8');`,
      `require('fs').writeFileSync(${JSON.stringify(out)}, JSON.stringify({ stdin }));`,
    ].join('\n'),
  );
  chmodSync(join(dir, 'claude'), 0o755);
  return { dir, out };
}

const saved = {
  PATH: process.env.PATH,
  GUIDE_SPAWN_FILE: process.env.GUIDE_SPAWN_FILE,
  CLAUDE_CONFIG_DIR: process.env.CLAUDE_CONFIG_DIR,
  GUIDE_ENGINE: process.env.GUIDE_ENGINE,
};

afterEach(async () => {
  await db.close();
  for (const [k, v] of Object.entries(saved)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  resetAgents();
});

async function brief(role: 'task' | 'validate', only?: string[]): Promise<string> {
  const { dir, out } = recordingCli();
  process.env.PATH = `${dir}:${saved.PATH ?? ''}`;
  delete process.env.GUIDE_SPAWN_FILE;
  delete process.env.CLAUDE_CONFIG_DIR;
  process.env.GUIDE_ENGINE = 'mem';
  const projectRoot = mkdtempSync(join(tmpdir(), 'ph-skills-root-'));
  const ctx: HarnessContext = {
    askTool: 'board',
    assignments: {},
    guideCliBin: process.execPath,
    nodeBin: process.execPath,
    projectRoot,
    ...(only ? { skillNames: () => only } : {}),
  };
  await runWorker(ctx, { role, profile: claude, model: 'm' }, { role, taskId: 'task:aaa111' });
  return (JSON.parse(readFileSync(out, 'utf8')) as { stdin: string }).stdin;
}

describe('the task brief names skills by tag', () => {
  it('prints one tag line and the skills page call', async () => {
    const stdin = await brief('task');
    expect(stdin).toContain('  make-chart: dataviz · office-file: anthropic-skills:pdf\n');
    expect(stdin).toContain(`guide step '{"page":"skills","tags":["<tag>"]}'`);
    expect(stdin.match(/SKILLS —/g)).toHaveLength(1);
  });

  it("lists only the lane's own skills", async () => {
    const stdin = await brief('task', ['dataviz']);
    expect(stdin).toContain('  make-chart: dataviz\n');
    expect(stdin).not.toContain('anthropic-skills:pdf');
  });

  it('is left out of a validator brief', async () => {
    expect(await brief('validate')).not.toContain('SKILLS —');
  });
});
