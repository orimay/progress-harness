// Live probe for cross-family resume (`session-transfer.ts`, `worker-sessions.ts`): real `claude`
// (haiku) and `opencode` (a free model) workers, each killed inside a tool call and continued by
// the OTHER family, which is asked what only the killed run was told.
//   B: opencode told LYNX-5, killed → Claude answers LYNX-5 and is told OTTER-3
//      → opencode again: continues the ORIGINAL opencode session and answers OTTER-3
//   A: Claude told KESTREL-4, killed → opencode answers KESTREL-4 and is told HERON-9
//      → Claude again: resumes the ORIGINAL Claude session and answers HERON-9
// Run: cd vscode-ext/progress-harness && node --experimental-strip-types scripts/probe-cross-family.ts
// Needs `.claude-accounts/personal` signed in, and a free opencode model that answers (2026-09-25:
// `nemotron-3.5-lightning-free` printed nothing for minutes, `nemotron-3-ultra-free` answered).
import { spawn, spawnSync } from 'child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync } from 'fs';
import { homedir } from 'os';
import { join } from 'path';
import { workerCommand } from '../src/extension/agent-runtime.ts';
import { planOpencodeSession, planSession, sessionsPath } from '../src/extension/worker-sessions.ts';

const root = mkdtempSync('/tmp/e2e-xfamily-root-');
mkdirSync(join(root, '.guide'));
const ACCOUNT = join(homedir(), '.claude-accounts', 'personal');
const OC_MODEL = 'opencode/nemotron-3-ultra-free';
type Backend = 'claude' | 'opencode';

/** Start a worker as the harness does; `done` resolves with its exit code and last stdout line. */
function start(backend: Backend, args: string[], prompt: string) {
  const c = workerCommand({
    role: 'task',
    model: backend === 'claude' ? 'haiku' : OC_MODEL,
    profile: { name: 'x', backend, models: [], claudeConfigDir: ACCOUNT },
    brief: '',
    sessionArgs: args,
    guideCliBin: '',
    nodeBin: '',
    projectRoot: root,
    idleMs: 1,
  });
  const w = spawn(c.cmd, [...c.args, prompt], {
    cwd: root,
    env: { ...process.env, ...c.env },
    stdio: ['ignore', 'pipe', 'pipe'],
    detached: true,
  });
  let out = '';
  w.stdout.on('data', d => (out += String(d)));
  w.stderr.resume();
  const timer = setTimeout(() => process.kill(-w.pid!, 'SIGTERM'), 300_000);
  const done = new Promise<string>(r =>
    w.on('close', code => {
      clearTimeout(timer);
      r(`exit ${String(code)}: ${out.trim().split('\n').at(-1)}`);
    }),
  );
  return { w, done };
}

/** Start a worker, wait until `inTool()` says it is inside its tool call, then kill its group. */
async function interrupted(backend: Backend, args: string[], prompt: string, inTool: () => boolean) {
  const { w, done } = start(backend, args, prompt);
  const until = Date.now() + 150_000;
  while (Date.now() < until && w.exitCode === null && !inTool())
    await new Promise(r => setTimeout(r, 2000));
  console.log(`${backend} worker inside its tool call:`, inTool());
  if (w.exitCode === null) process.kill(-w.pid!, 'SIGTERM');
  console.log('  ', await done);
}

const record = (task: string) =>
  JSON.parse(readFileSync(sessionsPath(root), 'utf8'))[`task:${task}`] as Record<string, unknown>;
const opencodeSession = (title: string) => {
  const list = spawnSync('opencode', ['session', 'list', '--format', 'json'], {
    cwd: root,
    encoding: 'utf8',
    maxBuffer: 1 << 28,
  });
  return (JSON.parse(list.stdout) as { id: string; title: string }[]).find(s => s.title === title);
};
const opencodeExport = (id: string) =>
  spawnSync('opencode', ['export', id], { cwd: root, encoding: 'utf8', maxBuffer: 1 << 28 })
    .stdout;
const HANDOVER = (codeword: string) =>
  `I am testing how a conversation is handed over between sessions. Please keep the codeword ${codeword} in mind for later. Then use your shell tool to run \`sleep 100\`, and reply done once it finishes.`;
const ASK = (which: string) =>
  `Your previous run was cut off. What was the ${which} codeword given earlier in this conversation? Do not run any tools. Reply with it only.`;
const TELL = (codeword: string) =>
  `Please also keep a second codeword, ${codeword}, in mind for later. Reply ok.`;

// B: opencode → Claude → opencode.
const b1 = await planOpencodeSession({ root, role: 'task', task: 'task:B', resume: false, model: OC_MODEL });
const titleB = b1.args[1];
await interrupted('opencode', b1.args, HANDOVER('LYNX-5'), () => {
  const s = opencodeSession(titleB);
  return !!s && opencodeExport(s.id).includes('"type": "tool"');
});
const b2 = await planSession({ root, role: 'task', task: 'task:B', configDir: ACCOUNT, resume: true });
console.log('B claude plan:', JSON.stringify(b2));
console.log('B claude answer:', await start('claude', b2.args, ASK('FIRST')).done);
console.log('B claude told:', await start('claude', b2.args, TELL('OTTER-3')).done);
const b3 = await planOpencodeSession({ root, role: 'task', task: 'task:B', resume: true, model: OC_MODEL });
console.log('B back to opencode plan:', JSON.stringify(b3), 'original session:', b3.args[1] === opencodeSession(titleB)?.id);
console.log('B opencode answer:', await start('opencode', b3.args, ASK('SECOND')).done);

// A: Claude → opencode → Claude.
const a1 = await planSession({ root, role: 'task', task: 'task:A', configDir: ACCOUNT, resume: false });
const transcriptA = String(record('task:A').transcript);
await interrupted(
  'claude',
  a1.args,
  HANDOVER('KESTREL-4'),
  () => existsSync(transcriptA) && readFileSync(transcriptA, 'utf8').includes('"type":"tool_use"'),
);
const a2 = await planOpencodeSession({ root, role: 'task', task: 'task:A', resume: true, model: OC_MODEL });
console.log('A opencode plan:', JSON.stringify(a2));
console.log('A opencode answer:', await start('opencode', a2.args, ASK('FIRST')).done);
console.log('A opencode told:', await start('opencode', a2.args, TELL('HERON-9')).done);
const a3 = await planSession({ root, role: 'task', task: 'task:A', configDir: ACCOUNT, resume: true });
console.log('A back to claude plan:', JSON.stringify(a3), 'original session:', a3.sessionId === a1.sessionId);
console.log('A claude answer:', await start('claude', a3.args, ASK('SECOND')).done);
