// Live probe for the judge's evidence: given a real task id, does a judge spawned exactly as the
// host spawns one (`judgeRunner`, account `work`) read the task's page and its worker's transcript?
// Expected last line: `judge: PAGE=<task title> TRANSCRIPT=<session id>`.
// Run: cd vscode-ext/progress-harness && vpx bun scripts/probe-judge-evidence.ts <task-id> [root]
import { homedir } from 'os';
import { join, resolve } from 'path';
import { blindReason, judgeRunner, transcriptHints, transcriptStore } from '../src/extension/supervisor.ts';
import { recordedSession } from '../src/extension/worker-sessions.ts';

const id = process.argv[2]?.replace(/^task:/, '');
if (!id) throw new Error('usage: probe-judge-evidence.ts <task-id> [root]');
const root = resolve(process.argv[3] ?? join(import.meta.dir, '..', '..', '..'));
const configDir = join(homedir(), '.claude-accounts', 'work');
const recorded = recordedSession(root, 'task', `task:${id}`);
const startedAt = Date.now() - 86_400_000;
const facts = {
  taskView: undefined,
  taskViewWhy: 'not read by the host in this probe — the judge reads it itself',
  transcripts: transcriptHints({ backend: 'claude', cwd: root, startedAt, configDir, recorded }),
  transcriptStore: transcriptStore({ backend: 'claude', cwd: root, configDir }),
};
console.log('recorded:', JSON.stringify(recorded));
console.log('hints:\n' + facts.transcripts.join('\n'));
console.log('blind:', blindReason(facts) ?? 'no');

const judge = judgeRunner(
  { name: 'work', backend: 'claude', models: [], claudeConfigDir: configDir },
  'sonnet',
  {
    cwd: root,
    tracker: {
      guideCliBin: join(homedir(), '.vscode/extensions/local.progress-harness-0.1.0/dist/guide-cli.cjs'),
      nodeBin: process.env.NODE_BIN ?? 'node',
    },
  },
);
const answer = await judge(
  [
    `Two reads, then one line.`,
    `1. Run \`guide-show task:${id}\` (bare, you are already in the workspace). It prints the task's page.`,
    `2. The worker's transcript:`,
    ...facts.transcripts,
    `Answer with exactly one line: PAGE=<the task's Summary line from step 1> TRANSCRIPT=<the "sessionId" value from the transcript's last line>. If a read failed, write FAILED:<the error> in its place.`,
  ].join('\n'),
);
console.log('judge:', answer.trim());
