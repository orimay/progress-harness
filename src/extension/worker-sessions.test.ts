import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { Profile } from '../shared/protocol.ts';
import { type WorkerBrief, workerCommand } from './agent-runtime.ts';
import { claudeTranscriptPath } from './backends/claude.ts';
import { planSession, recordedSession, sessionsPath } from './worker-sessions.ts';

/**
 * Every worker on a task is spawned under a session its backend named, and the name is recorded
 * for the judge and the context meter. See `worker-sessions.ts`.
 */
describe('worker sessions', () => {
  let root: string;
  let home: string;
  const CLAUDE: Profile = { name: 'default', backend: 'claude', models: [] };
  const OPENCODE: Profile = { name: 'oc', backend: 'opencode', models: [] };
  const plan = (profile: Profile, task = 'task:abc') =>
    planSession({ root, role: 'task', task, profile, home });

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'ws-root-'));
    home = mkdtempSync(join(tmpdir(), 'ws-home-'));
    mkdirSync(join(root, '.guide'));
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
    rmSync(home, { recursive: true, force: true });
  });

  it('pins a claude worker to a new session id and records it with its transcript', () => {
    const first = plan(CLAUDE)!;
    expect(first.args[0]).toBe('--session-id');
    const sessionId = first.args[1];
    const transcript = claudeTranscriptPath(join(home, '.claude'), root, sessionId, home);
    expect(first.transcript).toBe(transcript);
    expect(recordedSession(root, 'task', 'task:abc')).toEqual({
      backend: 'claude',
      sessionId,
      transcript,
    });
    expect(plan(CLAUDE)!.args[1]).not.toBe(sessionId);
  });

  it('names an opencode worker session with a title of its own and records it', () => {
    const first = plan(OPENCODE)!;
    expect(first.args[0]).toBe('--title');
    expect(first.transcript).toBeUndefined();
    expect(recordedSession(root, 'task', 'task:abc')).toEqual({
      backend: 'opencode',
      title: first.args[1],
    });
    expect(plan(OPENCODE)!.args[1]).not.toBe(first.args[1]);
  });

  it('keeps one record per role and task', () => {
    plan(CLAUDE, 'task:one');
    plan(OPENCODE, 'task:two');
    const store = JSON.parse(readFileSync(sessionsPath(root), 'utf8')) as Record<string, unknown>;
    expect(Object.keys(store).sort()).toEqual(['task:task:one', 'task:task:two']);
    expect(recordedSession(root, 'task', 'task:one')?.backend).toBe('claude');
    expect(recordedSession(root, 'task', 'task:two')?.backend).toBe('opencode');
    expect(recordedSession(root, 'validate', 'task:one')).toBeUndefined();
  });

  it('does not create the tracker folder to hold the record', () => {
    rmSync(join(root, '.guide'), { recursive: true });
    plan(CLAUDE);
    expect(existsSync(join(root, '.guide'))).toBe(false);
  });

  const brief = (profile: Profile, sessionArgs?: string[]): WorkerBrief => ({
    role: 'task',
    model: profile.backend === 'claude' ? 'claude-sonnet-5' : 'opencode/some-model',
    profile,
    brief: 'b',
    sessionArgs,
    guideCliBin: '/fake/guide',
    nodeBin: '/fake/node',
    projectRoot: root,
    idleMs: 1,
  });

  it('puts the session flags on the command line', () => {
    const claude = workerCommand(brief(CLAUDE, ['--session-id', 'abc'])).args;
    expect(claude[claude.indexOf('--session-id') + 1]).toBe('abc');
    const opencode = workerCommand(brief(OPENCODE, ['--title', 't'])).args;
    expect(opencode[opencode.indexOf('--title') + 1]).toBe('t');
  });

  it('files the opencode session under the tracker root', () => {
    const { args } = workerCommand(brief(OPENCODE));
    expect(args[args.indexOf('--dir') + 1]).toBe(root);
  });
});
