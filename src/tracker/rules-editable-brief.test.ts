import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, describe, expect, it } from 'vitest';
import { slow } from '../test-scale.ts';

/**
 * Task jblajjraejxb5xtpr3i1: every lane brief says standing rules are editable and points to the
 * topic help; that help says how to add, fix, merge and retire one. The brief is read as source,
 * because `harness.ts` imports `vscode`.
 */

const HERE = dirname(fileURLToPath(import.meta.url));
const CLI = join(HERE, 'cli-main.ts');
const root = mkdtempSync(join(tmpdir(), 'harness-rules-editable-'));
mkdirSync(join(root, '.guide'), { recursive: true });
afterAll(() => rmSync(root, { recursive: true, force: true }));

const source = readFileSync(join(HERE, '..', 'extension', 'harness.ts'), 'utf8');

describe('standing rules are editable', () => {
  it('the rule line points to topic help and copies no procedure', () => {
    const line = /const rulesEditableRule =\s*'([^']*)'/.exec(source)?.[1] ?? '';
    expect(line).toContain('STANDING RULES ARE YOURS TO EDIT');
    expect(line).toContain('{"help":"topic"}');
    expect(line).not.toMatch(/"page"|clear|mergeWith|topicId/);
  });

  it('every lane brief (validate, task resume, task and triage fresh) carries it', () => {
    const brief = source.slice(source.indexOf('async function briefText('));
    const uses = brief.match(/^\s+rulesEditableRule,$/gm) ?? [];
    expect(uses.length).toBe(brief.match(/^\s+writingRule,$/gm)?.length);
    expect(uses.length).toBe(3);
  });

  it('topic help explains adding, fixing, merging and retiring a rule', () => {
    const r = spawnSync('bun', [CLI, 'step', JSON.stringify({ help: 'topic' })], {
      encoding: 'utf8',
      timeout: slow(25_000),
      env: { ...process.env, GUIDE_ENGINE: 'mem', GUIDE_EMBEDDER: 'zero', GUIDE_PROJECT_ROOT: root },
    });
    expect(r.status).toBe(0);
    const block = /CHANGE STANDING RULE[\s\S]*?(?=NOT \{"page":"discovery"\})/.exec(r.stdout)?.[0] ?? '';
    expect(block).toMatch(/ADD .*"tag" \+ "text" \+ "rule"/);
    expect(block).toMatch(/FIX .*retire old one/);
    expect(block).toMatch(/MERGE .*"mergeWith"/);
    expect(block).toMatch(/RETIRE .*"clear".*"confirm": true/);
  }, slow(30_000));
});
