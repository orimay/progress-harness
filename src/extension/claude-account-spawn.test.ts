import { chmodSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import type { Profile } from '../shared/protocol.ts';
import { scanClaudeAccountDirs } from './backends/claude-accounts.ts';
import { planWorker, type WorkerBrief, workerCommand } from './agent-runtime.ts';
import { judgeCommand } from './supervisor.ts';

/**
 * WHICH CLAUDE ACCOUNT A WORKER RUNS AS, asserted on the real spawn rather than on the source.
 *
 * Claude Code holds one account per config directory and has NO flag for picking another: measured
 * on 2.1.275, `claude --profile foo -p hi` answers `error: unknown option '--profile' (Did you mean
 * --file?)`, and `~/.claude/profiles` does not exist at all. The harness used to pass exactly that
 * flag, so a worker bound to a second account could only ever fail to spawn. The account is
 * `CLAUDE_CONFIG_DIR` now, and these cases pin both halves of that: the flag is gone from the argv,
 * and the directory really reaches the child's environment.
 *
 * The stub `claude` records its own argv AND its own environment, so what is asserted is what the
 * spawned process received — not what the command builder returned.
 */

const WORK_DIR = '/Users/x/.claude-accounts/work';

const workAccount: Profile = {
  name: 'claude:work',
  backend: 'claude',
  configDir: WORK_DIR,
  account: 'work@example-team.com',
  models: [],
};

const defaultAccount: Profile = {
  name: 'claude:default',
  backend: 'claude',
  configDir: '',
  account: 'personal@example.com',
  models: [],
};

const briefOf = (profile: Profile): WorkerBrief => ({
  role: 'task',
  model: 'claude-sonnet-5',
  profile,
  brief: 'test brief',
  guideCliBin: process.execPath, // must exist: `missingWorkerFiles` refuses to spawn otherwise
  nodeBin: process.execPath,
  projectRoot: process.cwd(),
  idleMs: 30_000,
});

/** A stub `claude`, earlier on PATH than the real one, that writes down the argv and the
 *  CLAUDE_CONFIG_DIR it was handed. */
function recordingClaude(): { dir: string; argvFile: string; envFile: string } {
  const dir = mkdtempSync(join(tmpdir(), 'ph-account-spawn-'));
  const argvFile = join(dir, 'argv.txt');
  const envFile = join(dir, 'env.txt');
  const stub = join(dir, 'claude');
  writeFileSync(
    stub,
    [
      '#!/bin/sh',
      `printf '%s\\n' "$@" > ${JSON.stringify(argvFile)}`,
      `printf '%s' "\${CLAUDE_CONFIG_DIR-UNSET}" > ${JSON.stringify(envFile)}`,
      'cat > /dev/null',
    ].join('\n'),
  );
  chmodSync(stub, 0o755);
  return { dir, argvFile, envFile };
}

async function spawnWith(profile: Profile, hostConfigDir?: string) {
  const { dir, argvFile, envFile } = recordingClaude();
  const previousPath = process.env.PATH;
  const previousConfigDir = process.env.CLAUDE_CONFIG_DIR;
  process.env.PATH = `${dir}:${previousPath ?? ''}`;
  if (hostConfigDir === undefined) delete process.env.CLAUDE_CONFIG_DIR;
  else process.env.CLAUDE_CONFIG_DIR = hostConfigDir;
  try {
    const out = await planWorker(briefOf(profile))();
    expect(out.code).toBe(0);
  } finally {
    process.env.PATH = previousPath;
    if (previousConfigDir === undefined) delete process.env.CLAUDE_CONFIG_DIR;
    else process.env.CLAUDE_CONFIG_DIR = previousConfigDir;
  }
  return {
    argv: readFileSync(argvFile, 'utf8').split('\n').filter(Boolean),
    configDir: readFileSync(envFile, 'utf8'),
  };
}

describe('a worker runs as the account its profile names', () => {
  it('gives the spawned process CLAUDE_CONFIG_DIR and no --profile flag', async () => {
    const { argv, configDir } = await spawnWith(workAccount);
    expect(configDir).toBe(WORK_DIR);
    // The flag the CLI rejects. Its presence is the whole reason a second account could not run.
    expect(argv).not.toContain('--profile');
    expect(argv[argv.indexOf('--model') + 1]).toBe('claude-sonnet-5');
  });

  it('leaves CLAUDE_CONFIG_DIR unset for the default account, rather than naming a path', async () => {
    // Setting it to `~/.claude` would NOT be a no-op: the default account keeps its json at
    // `~/.claude.json`, outside that directory, so pointing the variable at it moves the account's
    // own config out from under it.
    const { configDir } = await spawnWith(defaultAccount);
    expect(configDir).toBe('UNSET');
  });

  it('ignores a CLAUDE_CONFIG_DIR the extension host was launched with', async () => {
    // The profile decides the account. An inherited value deciding it instead would silently run
    // every "default account" worker as whatever account that directory happens to hold.
    expect((await spawnWith(defaultAccount, '/tmp/somebody-elses-config')).configDir).toBe('UNSET');
    expect((await spawnWith(workAccount, '/tmp/somebody-elses-config')).configDir).toBe(WORK_DIR);
  });

  it('carries no account environment for an opencode profile', () => {
    const { env } = workerCommand(
      briefOf({ name: 'opencode', backend: 'opencode', models: [] } as Profile),
    );
    expect(env).not.toHaveProperty('CLAUDE_CONFIG_DIR');
  });

  it('runs the judge as the same account, also without a flag', () => {
    const judge = judgeCommand(workAccount, 'claude-sonnet-5');
    expect(judge.env).toMatchObject({
      CLAUDE_CONFIG_DIR: WORK_DIR,
      ENABLE_CLAUDEAI_MCP_SERVERS: 'false',
    });
    expect(judge.args).toContain('--strict-mcp-config');
    expect(judge.args).not.toContain('--profile');
    expect(judgeCommand(defaultAccount, 'claude-sonnet-5').env).not.toHaveProperty(
      'CLAUDE_CONFIG_DIR',
    );
  });
});

describe('an account directory is discovered by its own config, not by a flag', () => {
  it('reads each account directory’s identity out of its own .claude.json', async () => {
    // The real scanner, pointed at a real directory tree — the same shape
    // `CLAUDE_CONFIG_DIR=<dir> claude` creates, with the identity block a completed sign-in writes.
    const root = mkdtempSync(join(tmpdir(), 'ph-accounts-root-'));
    mkdirSync(join(root, 'work'), { recursive: true });
    mkdirSync(join(root, 'pending'), { recursive: true });
    writeFileSync(
      join(root, 'work', '.claude.json'),
      JSON.stringify({
        oauthAccount: { emailAddress: 'work@example-team.com', organizationName: 'Work Inc' },
      }),
    );
    // A stray file beside the directories must not become an account.
    writeFileSync(join(root, 'notes.txt'), 'not an account');

    const found = await scanClaudeAccountDirs(root);
    expect(found.map(a => a.name)).toEqual(['pending', 'work']);
    expect(found.find(a => a.name === 'work')).toEqual({
      name: 'work',
      dir: join(root, 'work'),
      email: 'work@example-team.com',
      org: 'Work Inc',
    });
    // A directory nobody has signed in yet is still reported — without an email, because there is
    // no email to report. That row is what tells the user the sign-in is still theirs to do.
    expect(found.find(a => a.name === 'pending')?.email).toBeUndefined();
  });

  it('reports nothing at all when no accounts root exists', async () => {
    expect(await scanClaudeAccountDirs(join(tmpdir(), 'ph-no-such-accounts-root'))).toEqual([]);
  });
});
