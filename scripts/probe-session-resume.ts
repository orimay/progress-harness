// Live probe for `worker-sessions.ts`: starts a real `claude` worker (haiku, account `personal`),
// SIGTERMs its process group mid-tool-call, then resumes the task on account `work` and asks what
// the first run was told. Expected last line: `run 2 exit 0 stdout: ARM-OSPREY-7`.
// Run: cd vscode-ext/progress-harness && vpx bun scripts/probe-session-resume.ts
import { spawn, spawnSync } from 'child_process';
import { mkdtempSync, mkdirSync, existsSync, readFileSync } from 'fs';
import { tmpdir, homedir } from 'os';
import { join } from 'path';
import { workerCommand } from '../src/extension/agent-runtime.ts';
import { planSession, sessionsPath } from '../src/extension/worker-sessions.ts';

const root = mkdtempSync(join(tmpdir(), 'e2e-resume-root-'));
mkdirSync(join(root, '.guide'));
const A = join(homedir(), '.claude-accounts', 'personal');
const B = join(homedir(), '.claude-accounts', 'work');
const cmdFor = (configDir: string, sessionArgs: string[]) =>
  workerCommand({
    role: 'task',
    model: 'haiku',
    profile: { name: 'x', backend: 'claude', models: [], claudeConfigDir: configDir },
    brief: '',
    sessionArgs,
    guideCliBin: '',
    nodeBin: '',
    projectRoot: root,
    idleMs: 1,
  });

const p1 = await planSession({ root, role: 'task', task: 'task:e2e', configDir: A, resume: false });
console.log('run 1 plan:', JSON.stringify(p1));
const c1 = cmdFor(A, p1.args);
const w1 = spawn(
  c1.cmd,
  [
    ...c1.args,
    'The build target for this task is ARM-OSPREY-7. Acknowledge it in one sentence, then run the shell command `sleep 300` with Bash and only reply after it finishes.',
  ],
  {
    cwd: root,
    env: { ...process.env, ...c1.env },
    stdio: ['ignore', 'pipe', 'pipe'],
    detached: true,
  },
);
const transcript1 = JSON.parse(readFileSync(sessionsPath(root), 'utf8'))['task:task:e2e']
  .transcript;
const until = Date.now() + 90_000;
while (
  Date.now() < until &&
  !(existsSync(transcript1) && readFileSync(transcript1, 'utf8').includes('sleep 300'))
)
  await new Promise(r => setTimeout(r, 1000));
console.log(
  'run 1 transcript has the sleep call:',
  existsSync(transcript1) && readFileSync(transcript1, 'utf8').includes('sleep 300'),
);
process.kill(-w1.pid!, 'SIGTERM');
await new Promise(r =>
  w1.on('close', (code, sig) => {
    console.log('run 1 ended: code', code, 'signal', sig);
    r(null);
  }),
);

const p2 = await planSession({ root, role: 'task', task: 'task:e2e', configDir: B, resume: true });
console.log('run 2 plan:', JSON.stringify(p2));
const c2 = cmdFor(B, p2.args);
const r2 = spawnSync(
  c2.cmd,
  [
    ...c2.args,
    'Your previous run was cut off. What build target did I give you earlier in this conversation? Reply with the target only.',
  ],
  {
    cwd: root,
    env: { ...process.env, ...c2.env },
    encoding: 'utf8',
    timeout: 180_000,
    stdio: ['ignore', 'pipe', 'pipe'],
  },
);
console.log('run 2 exit', r2.status, 'stdout:', r2.stdout.trim(), r2.stderr.trim());
