import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { createMemDb } from './db/engine.ts';
import { listUnprocessedMessages } from './db/messages.ts';
import { captureSweptPrompts, planSweep } from './db/transcript.ts';
import { slow } from '../test-scale.ts';

/**
 * Content-free user turns must never become triage work (task jbqnmtjprxld88hzoy0g).
 *
 * Measured 2026-09-09: four of five consecutive queue entries in one triage lane were an IDE
 * `<ide_opened_file>` block, a bare period, and two `{"ask":...,"confirm":true}` step payloads
 * typed into the chat instead of a shell — each costing a full worker spawn to close as zero work.
 *
 * TESTS-ENCODE-THE-BUG guard: the CONTROL cases below are the point of this file. A filter keyed
 * on LENGTH would drop the one-letter answer to a parked question, and the leak that motivated
 * this arrived in the SAME `<ide_opened_file>` wrapper as a genuine standing instruction — so a
 * filter keyed on the wrapper would discard the instruction too. Both halves are asserted against
 * the QUEUE after an executed run, not against the filter's own source.
 */

const CLI = join(dirname(fileURLToPath(import.meta.url)), 'cli-main.ts');
const SPAWN_TIMEOUT_MS = slow(25_000);
const TEST_TIMEOUT_MS = slow(30_000);

interface DumpedMessage {
  id: string;
  text: string;
  author?: string;
}

function messagesFrom(stdout: string): DumpedMessage[] {
  const line = stdout.split('\n').find(l => l.startsWith('MESSAGES_JSON:'));
  if (!line) throw new Error(`no MESSAGES_JSON line in stdout:\n${stdout}`);
  return JSON.parse(line.slice('MESSAGES_JSON:'.length)) as DumpedMessage[];
}

/** An isolated project root, so a spawned CLI never reads the developer's real `.guide`. */
function isolatedRoot(): string {
  const root = mkdtempSync(join(tmpdir(), 'harness-capture-root-'));
  mkdirSync(join(root, '.guide'), { recursive: true });
  return root;
}

function run(root: string, argv: string[]) {
  return spawnSync('bun', [CLI, ...argv], {
    encoding: 'utf8',
    timeout: SPAWN_TIMEOUT_MS,
    env: { ...process.env, GUIDE_ENGINE: 'mem', GUIDE_EMBEDDER: 'zero', GUIDE_PROJECT_ROOT: root },
  });
}

const IDE_BLOCK =
  '<ide_opened_file>The user opened the file ' +
  '/work/project/tools/board/src/shared/protocol.ts ' +
  'in the IDE. This may or may not be related to the current task.</ide_opened_file>';

/** One queued mid-turn interjection, in the shape Claude Code records it. */
function interjection(uuid: string, texts: string[]): string {
  return JSON.stringify({
    type: 'attachment',
    uuid,
    attachment: {
      type: 'queued_command',
      commandMode: 'prompt',
      prompt: texts.map(text => ({ type: 'text', text })),
    },
  });
}

describe('capture: content-free turns never reach the triage queue', () => {
  it(
    'one sweep drops the IDE block, the punctuation-only turn and the step payload, and keeps the short real answers',
    async () => {
      const root = isolatedRoot();
      const transcript = join(root, 'session-jbq.jsonl');
      writeFileSync(
        transcript,
        [
          // (i) the observed live shape: the IDE block and the stray period in ONE block.
          interjection('u-ide-joined', [`${IDE_BLOCK}\n.`]),
          // ...and the same noise split across two blocks, which is how the runtime usually
          // writes it — the period must not survive as its own message either.
          interjection('u-ide-split', [IDE_BLOCK, '.']),
          // (ii) a punctuation-only turn.
          interjection('u-punct', ['...']),
          // (iii) a step payload typed into the chat instead of a shell.
          interjection('u-step', ['{"ask":"capture","confirm":true}']),
          // THE CONTROL: a bare option letter answering a parked question. Genuine, and shorter
          // than every dropped shape above.
          interjection('u-control', ['b']),
          // A second control, the word that nearly got eaten by the incident this came from.
          interjection('u-control-word', ['models']),
        ].join('\n') + '\n',
      );
      // In process: under `GUIDE_ENGINE=mem` every CLI process gets its own db, so a
      // `sweep-transcript` run could not hand its capture to a later `step`.
      const { db } = await createMemDb();
      await captureSweptPrompts(db, transcript, await planSweep(db, transcript));
      const queue = await listUnprocessedMessages(db);
      const texts = queue.map(m => m.text);

      // AC 1 — none of the three shapes is in the queue.
      expect(texts.join('\n')).not.toContain('ide_opened_file');
      expect(texts).not.toContain('.');
      expect(texts).not.toContain('...');
      expect(texts.join('\n')).not.toContain('"confirm":true');

      // AC 2 — the short genuine answers ARE captured and offered for triage.
      expect(texts).toContain('b');
      expect(texts).toContain('models');
      expect(queue).toHaveLength(2);
    },
    TEST_TIMEOUT_MS,
  );

  it(
    'the hook channel (capture-message) applies the same door, and keeps a real instruction that rode in the IDE wrapper',
    () => {
      const junk = run(isolatedRoot(), ['capture-message', `${IDE_BLOCK}\n.`]);
      expect(junk.status).toBe(0);
      expect(junk.stdout).toContain('skipped');
      expect(messagesFrom(junk.stdout ?? '')).toHaveLength(0);

      const real = run(isolatedRoot(), ['capture-message', `${IDE_BLOCK}\nuse option b`]);
      expect(real.status).toBe(0);
      const kept = messagesFrom(real.stdout ?? '');
      expect(kept).toHaveLength(1);
      // The wrapper is machinery: stripped, so what lands is the user's words alone.
      expect(kept[0].text).toBe('use option b');
    },
    TEST_TIMEOUT_MS,
  );
});
