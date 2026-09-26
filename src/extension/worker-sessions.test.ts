import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { type WorkerBrief, workerCommand } from './agent-runtime.ts';
import { CONTEXT_SOFT_CAP } from './context-cap.ts';
import {
  claudeTurns,
  type OpencodeExport,
  opencodeMessages,
  opencodeSession,
  opencodeTurns,
} from './session-transfer.ts';
import {
  claudeTranscriptPath,
  markContext,
  markHandoff,
  type OpencodeCli,
  type OpencodeSession,
  planOpencodeSession,
  planSession,
  sessionsPath,
  type WorkerSession,
} from './worker-sessions.ts';

/**
 * An interrupted Claude worker's task is continued IN ITS OWN CONVERSATION: the first worker is
 * pinned to a session id, and the resume spawn is handed `--resume` with that id — across accounts
 * too, by copying the transcript into the new account's config dir. See `worker-sessions.ts`.
 */
describe('worker sessions', () => {
  let root: string;
  let home: string;
  const accountA = () => join(home, 'account-a');
  const accountB = () => join(home, 'account-b');

  /** The transcript the CLI would have written for a session: this test plays the CLI. */
  const writeTranscript = (configDir: string, id: string) => {
    const file = claudeTranscriptPath(configDir, root, id, home);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(
      file,
      `${JSON.stringify({ type: 'user', uuid: 'u1', message: { role: 'user', content: 'the earlier conversation' } })}\n`,
    );
    return file;
  };

  /** opencode's session store: this test plays `opencode session list/export/import`. */
  let listed: { id: string; title: string }[];
  let imported: Map<string, OpencodeExport>;
  const fakeOpencode: OpencodeCli = {
    list: () =>
      Promise.resolve([
        ...listed,
        ...[...imported.values()].map(s => ({ id: s.info.id, title: String(s.info.title) })),
      ]),
    export: (_cwd, id) => Promise.resolve(structuredClone(imported.get(id)!)),
    import: (_cwd, session) => {
      imported.set(session.info.id, structuredClone(session));
      return Promise.resolve();
    },
  };

  beforeEach(() => {
    listed = [];
    imported = new Map();
    root = mkdtempSync(join(tmpdir(), 'worker-sessions-root-'));
    home = mkdtempSync(join(tmpdir(), 'worker-sessions-home-'));
    mkdirSync(join(root, '.guide'));
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
    rmSync(home, { recursive: true, force: true });
  });

  /** The previous run ended measured short — what `runWorker` records — so it may be continued. */
  const measuredShort = (task = 'task:abc') => markContext(root, 'task', task, 50_000);

  const plan = async (over: {
    resume: boolean;
    configDir?: string;
    task?: string;
    /** Leave the previous run as the harness last measured it, instead of short. */
    asRecorded?: boolean;
  }) => {
    if (over.resume && !over.asRecorded) measuredShort(over.task);
    return planSession({
      root,
      role: 'task',
      task: over.task ?? 'task:abc',
      configDir: over.configDir ?? accountA(),
      resume: over.resume,
      continueSessions: true,
      home,
      opencode: fakeOpencode,
    });
  };

  it('pins a fresh worker to a new session id and records it', async () => {
    const first = await plan({ resume: false });
    expect(first.resumed).toBe(false);
    expect(first.args).toEqual(['--session-id', first.sessionId]);
    expect(first.sessionId).toMatch(/^[0-9a-f-]{36}$/);
    const stored = JSON.parse(readFileSync(sessionsPath(root), 'utf8')) as Record<
      string,
      WorkerSession
    >;
    expect(stored['task:task:abc'].sessionId).toBe(first.sessionId);
  });

  // USER, 2026-09-26: a successor briefed from the work log, not the last worker's conversation.
  it('by default, takes a resumed task over in a FRESH session briefed with the whole log', async () => {
    const first = await plan({ resume: false });
    measuredShort();
    for (const next of [
      await planSession({
        root,
        role: 'task',
        task: 'task:abc',
        configDir: accountA(),
        resume: true,
        home,
      }),
      await planOpencodeSession({
        root,
        role: 'task',
        task: 'task:abc',
        resume: true,
        opencode: fakeOpencode,
      }),
    ]) {
      expect(next).toMatchObject({ resumed: false, handedOff: true });
      expect(next.args).not.toContain(first.sessionId);
    }
  });

  it('briefs a resumed task with the whole log even when no session was recorded', async () => {
    const next = await planSession({
      root,
      role: 'task',
      task: 'task:new',
      configDir: accountA(),
      resume: true,
      home,
    });
    expect(next).toMatchObject({ resumed: false, handedOff: true });
  });

  it('resumes the interrupted worker session when the task is resumed', async () => {
    const first = await plan({ resume: false });
    writeTranscript(accountA(), first.sessionId);
    const next = await plan({ resume: true });
    expect(next).toEqual({
      args: ['--resume', first.sessionId],
      resumed: true,
      handedOff: false,
      sessionId: first.sessionId,
      transcript: claudeTranscriptPath(accountA(), root, first.sessionId, home),
    });
  });

  it('starts fresh, briefed with the whole log, when the previous run grew past the soft cap', async () => {
    const first = await plan({ resume: false });
    writeTranscript(accountA(), first.sessionId);
    markContext(root, 'task', 'task:abc', CONTEXT_SOFT_CAP);
    const next = await plan({ resume: true, asRecorded: true });
    expect(next).toMatchObject({ resumed: false, handedOff: true });
    expect(next.sessionId).not.toBe(first.sessionId);
  });

  it('starts fresh when the previous run was never measured', async () => {
    const first = await plan({ resume: false });
    writeTranscript(accountA(), first.sessionId);
    const next = await plan({ resume: true, asRecorded: true });
    expect(next).toMatchObject({ resumed: false, handedOff: true });
  });

  it('starts a fresh session after the worker handed off, and says so', async () => {
    const first = await plan({ resume: false });
    writeTranscript(accountA(), first.sessionId);
    markHandoff(root, 'task', 'task:abc');
    const next = await plan({ resume: true });
    expect(next.args).toEqual(['--session-id', next.sessionId]);
    expect(next.sessionId).not.toBe(first.sessionId);
    expect(next.handedOff).toBe(true);
    // The successor's own session is an ordinary one: an interruption of it resumes it.
    writeTranscript(accountA(), next.sessionId);
    expect(await plan({ resume: true })).toMatchObject({ resumed: true, handedOff: false });
  });

  it('carries the conversation to another account by copying its transcript', async () => {
    const first = await plan({ resume: false });
    writeTranscript(accountA(), first.sessionId);
    const next = await plan({ resume: true, configDir: accountB() });
    expect(next.args).toEqual(['--resume', first.sessionId]);
    const copied = claudeTranscriptPath(accountB(), root, first.sessionId, home);
    expect(readFileSync(copied, 'utf8')).toContain('the earlier conversation');
  });

  it('starts fresh when the recorded transcript is gone', async () => {
    const first = await plan({ resume: false });
    const next = await plan({ resume: true });
    expect(next.resumed).toBe(false);
    expect(next.sessionId).not.toBe(first.sessionId);
  });

  it('starts fresh when the task is not being resumed', async () => {
    const first = await plan({ resume: false });
    writeTranscript(accountA(), first.sessionId);
    const next = await plan({ resume: false });
    expect(next.args[0]).toBe('--session-id');
    expect(next.sessionId).not.toBe(first.sessionId);
  });

  it('never resumes another task session', async () => {
    const first = await plan({ resume: false, task: 'task:one' });
    writeTranscript(accountA(), first.sessionId);
    expect((await plan({ resume: true, task: 'task:two' })).resumed).toBe(false);
  });

  it('resumes the task its own session, not the most recent one', async () => {
    const one = await plan({ resume: false, task: 'task:one' });
    writeTranscript(accountA(), one.sessionId);
    const two = await plan({ resume: false, task: 'task:two' });
    writeTranscript(accountA(), two.sessionId);
    expect(await plan({ resume: true, task: 'task:one' })).toEqual({
      args: ['--resume', one.sessionId],
      resumed: true,
      handedOff: false,
      sessionId: one.sessionId,
      transcript: claudeTranscriptPath(accountA(), root, one.sessionId, home),
    });
    expect((await plan({ resume: true, task: 'task:two' })).sessionId).toBe(two.sessionId);
  });

  it('does not create the tracker folder to hold the record', async () => {
    rmSync(join(root, '.guide'), { recursive: true });
    await plan({ resume: false });
    expect(existsSync(join(root, '.guide'))).toBe(false);
  });

  it('puts the session flags on the claude command line', () => {
    const brief: WorkerBrief = {
      role: 'task',
      model: 'claude-sonnet-5',
      profile: { name: 'default', backend: 'claude', models: [] },
      brief: 'b',
      sessionArgs: ['--resume', 'abc'],
      guideCliBin: '/fake/guide',
      nodeBin: '/fake/node',
      projectRoot: root,
      idleMs: 1,
    };
    const { args } = workerCommand(brief);
    const i = args.indexOf('--resume');
    expect(args[i + 1]).toBe('abc');
  });

  describe('opencode', () => {
    const ocPlan = (over: { resume: boolean; task?: string }) => {
      if (over.resume) measuredShort(over.task);
      return planOpencodeSession({
        root,
        role: 'task',
        task: over.task ?? 'task:abc',
        resume: over.resume,
        continueSessions: true,
        model: 'opencode/some-model',
        opencode: fakeOpencode,
      });
    };
    const recordedTitle = () =>
      (JSON.parse(readFileSync(sessionsPath(root), 'utf8')) as Record<string, OpencodeSession>)[
        'task:task:abc'
      ].title;

    it('names a fresh worker session with a title of its own and records it', async () => {
      const first = await ocPlan({ resume: false });
      expect(first.resumed).toBe(false);
      expect(first.args).toEqual(['--title', recordedTitle()]);
      const second = await ocPlan({ resume: false });
      expect(second.args[1]).not.toBe(first.args[1]);
    });

    it('continues the interrupted worker session, found by its title', async () => {
      const first = await ocPlan({ resume: false });
      listed = [
        { id: 'ses_other', title: 'something else' },
        { id: 'ses_earlier', title: first.args[1] },
      ];
      expect(await ocPlan({ resume: true })).toEqual({
        args: ['--session', 'ses_earlier'],
        resumed: true,
        handedOff: false,
      });
    });

    it('starts a fresh session after the worker handed off, and says so', async () => {
      const first = await ocPlan({ resume: false });
      listed = [{ id: 'ses_earlier', title: first.args[1] }];
      markHandoff(root, 'task', 'task:abc');
      const next = await ocPlan({ resume: true });
      expect(next.args[0]).toBe('--title');
      expect(next.args[1]).not.toBe(first.args[1]);
      expect(next.handedOff).toBe(true);
    });

    it('continues the task its own session, not the most recent one', async () => {
      const one = await ocPlan({ resume: false, task: 'task:one' });
      const two = await ocPlan({ resume: false, task: 'task:two' });
      listed = [
        { id: 'ses_one', title: one.args[1] },
        { id: 'ses_two', title: two.args[1] },
      ];
      expect((await ocPlan({ resume: true, task: 'task:one' })).args).toEqual([
        '--session',
        'ses_one',
      ]);
      expect((await ocPlan({ resume: true, task: 'task:two' })).args).toEqual([
        '--session',
        'ses_two',
      ]);
    });

    it('starts fresh when opencode no longer lists the session', async () => {
      await ocPlan({ resume: false });
      expect((await ocPlan({ resume: true })).args[0]).toBe('--title');
    });

    it('starts fresh when opencode cannot list its sessions', async () => {
      await ocPlan({ resume: false });
      const next = await planOpencodeSession({
        root,
        role: 'task',
        task: 'task:abc',
        resume: true,
        continueSessions: true,
        opencode: { ...fakeOpencode, list: () => Promise.reject(new Error('opencode missing')) },
      });
      expect(next.resumed).toBe(false);
    });

    it('starts fresh when the task is not being resumed', async () => {
      const first = await ocPlan({ resume: false });
      listed = [{ id: 'ses_earlier', title: first.args[1] }];
      expect((await ocPlan({ resume: false })).resumed).toBe(false);
    });

    it('puts the session flags on the opencode command line', () => {
      const { args } = workerCommand({
        role: 'task',
        model: 'opencode/some-model',
        profile: { name: 'oc', backend: 'opencode', models: [] },
        brief: 'b',
        sessionArgs: ['--session', 'ses_earlier'],
        guideCliBin: '/fake/guide',
        nodeBin: '/fake/node',
        projectRoot: root,
        idleMs: 1,
      });
      expect(args[args.indexOf('--session') + 1]).toBe('ses_earlier');
    });

    it('files the opencode session under the tracker root, where the resume lists it', () => {
      const { args } = workerCommand({
        role: 'task',
        model: 'opencode/some-model',
        profile: { name: 'oc', backend: 'opencode', models: [] },
        brief: 'b',
        guideCliBin: '/fake/guide',
        nodeBin: '/fake/node',
        projectRoot: root,
        idleMs: 1,
      });
      expect(args[args.indexOf('--dir') + 1]).toBe(root);
    });
  });

  describe('across families', () => {
    const line = (o: object) => JSON.stringify(o);
    /** A Claude worker's transcript: told a codeword, ran a tool, was cut off. */
    const claudeWorked = (configDir: string, id: string) => {
      const file = claudeTranscriptPath(configDir, root, id, home);
      mkdirSync(dirname(file), { recursive: true });
      writeFileSync(
        file,
        [
          line({
            type: 'user',
            uuid: 'u1',
            message: { role: 'user', content: 'Remember CLAUDE-CODEWORD.' },
          }),
          line({
            type: 'assistant',
            uuid: 'a1',
            message: {
              role: 'assistant',
              content: [{ type: 'tool_use', id: 't1', name: 'Bash', input: { command: 'ls' } }],
            },
          }),
          line({
            type: 'user',
            uuid: 'r1',
            message: {
              role: 'user',
              content: [{ type: 'tool_result', tool_use_id: 't1', content: 'src' }],
            },
          }),
        ].join('\n') + '\n',
      );
      return file;
    };
    const claudePlan = (resume: boolean, configDir = accountA()) => {
      if (resume) measuredShort();
      return planSession({
        root,
        role: 'task',
        task: 'task:abc',
        configDir,
        resume,
        continueSessions: true,
        home,
        opencode: fakeOpencode,
      });
    };
    const ocPlan = (resume: boolean) => {
      if (resume) measuredShort();
      return planOpencodeSession({
        root,
        role: 'task',
        task: 'task:abc',
        resume,
        continueSessions: true,
        model: 'opencode/some-model',
        opencode: fakeOpencode,
      });
    };
    /** An opencode worker said `text` in the session with id `id`. */
    const opencodeSaid = (id: string, text: string) =>
      imported.get(id)!.messages.push(
        ...opencodeMessages([{ role: 'assistant', text }], {
          sessionId: id,
          cwd: root,
          model: 'opencode/m',
        }),
      );
    const allOpencodeText = (id: string) =>
      opencodeTurns(imported.get(id)!.messages)
        .map(t => t.text)
        .join('\n');
    const claudeText = (file: string) =>
      claudeTurns(readFileSync(file, 'utf8').split('\n').filter(Boolean))
        .map(t => t.text)
        .join('\n');

    it('carries a Claude conversation into opencode and continues it there', async () => {
      const first = await claudePlan(false);
      claudeWorked(accountA(), first.sessionId);
      const next = await ocPlan(true);
      expect(next.resumed).toBe(true);
      expect(next.args[0]).toBe('--session');
      const text = allOpencodeText(next.args[1]);
      expect(text).toContain('Remember CLAUDE-CODEWORD.');
      expect(text).toContain('[tool call: Bash] {"command":"ls"}');
      expect(text).toContain('[tool result]\nsrc');
    });

    it('carries an opencode conversation into Claude and resumes it there', async () => {
      const first = await ocPlan(false);
      const session = opencodeSession([{ role: 'user', text: 'Remember OPENCODE-CODEWORD.' }], {
        title: first.args[1],
        cwd: root,
        model: 'opencode/m',
        projectID: 'global',
      });
      imported.set(session.info.id, session);
      const next = await claudePlan(true, accountB());
      expect(next.resumed).toBe(true);
      expect(next.args).toEqual(['--resume', next.sessionId]);
      expect(claudeText(claudeTranscriptPath(accountB(), root, next.sessionId, home))).toContain(
        'Remember OPENCODE-CODEWORD.',
      );
    });

    it('Claude to opencode and back continues the first Claude session, extended', async () => {
      const first = await claudePlan(false);
      claudeWorked(accountA(), first.sessionId);
      const oc = await ocPlan(true);
      opencodeSaid(oc.args[1], 'opencode found OPENCODE-FINDING');
      const back = await claudePlan(true, accountB());
      expect(back.args).toEqual(['--resume', first.sessionId]);
      const text = claudeText(claudeTranscriptPath(accountB(), root, first.sessionId, home));
      expect(text).toContain('OPENCODE-FINDING');
      // The Claude part was already there: it is not appended a second time.
      expect(text.split('Remember CLAUDE-CODEWORD.')).toHaveLength(2);
    });

    it('opencode to Claude and back continues the first opencode session, extended', async () => {
      const first = await claudePlan(false);
      claudeWorked(accountA(), first.sessionId);
      const oc = await ocPlan(true);
      const claude = await claudePlan(true);
      const file = claudeTranscriptPath(accountA(), root, claude.sessionId, home);
      writeFileSync(
        file,
        `${readFileSync(file, 'utf8')}${line({ type: 'assistant', uuid: 'a9', message: { role: 'assistant', content: [{ type: 'text', text: 'claude found CLAUDE-FINDING' }] } })}\n`,
      );
      const again = await ocPlan(true);
      expect(again.args).toEqual(oc.args);
      const text = allOpencodeText(oc.args[1]);
      expect(text).toContain('CLAUDE-FINDING');
      expect(text.split('Remember CLAUDE-CODEWORD.')).toHaveLength(2);
    });

    it('starts fresh when the other family left nothing to carry', async () => {
      await claudePlan(false);
      expect((await ocPlan(true)).resumed).toBe(false);
      await ocPlan(false);
      expect((await claudePlan(true)).resumed).toBe(false);
    });

    it('starts fresh when opencode will not take the conversation', async () => {
      const first = await claudePlan(false);
      claudeWorked(accountA(), first.sessionId);
      const next = await planOpencodeSession({
        root,
        role: 'task',
        task: 'task:abc',
        resume: true,
        continueSessions: true,
        opencode: { ...fakeOpencode, import: () => Promise.reject(new Error('bad session')) },
      });
      expect(next.args[0]).toBe('--title');
    });
  });
});
