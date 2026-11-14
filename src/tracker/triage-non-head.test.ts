import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { slow } from '../test-scale.ts';

/**
 * The NON-HEAD message paths of the triage page, and capture-time duplicate collapsing
 * (task xd0zgmz4bs20yd4nnght).
 *
 * The settled design is option B — one triage at a time, one agent per triage — so a non-head
 * message is never CHECKED OUT here. What it gets instead is a non-error page that names the head
 * and offers a RECORDING exit (`covered_by`), so a worker that can see its message is already
 * covered can say so instead of idling on an exit 1.
 *
 * WHY THE ASSERTIONS READ DB FIELDS, not just wording: a spec that asserted only the refusal
 * TEXT passed throughout the incident that produced this task, while the row underneath was
 * reported destroyed. Every case here asserts `processed_at` / `addressed_at` /
 * `triage_started_at` off the `MESSAGES_JSON` dump line as well as the words.
 *
 * Each spawn is one complete stateless request; `GUIDE_ENGINE=mem` is the one engine that lets
 * several requests chain against the SAME in-memory db within a single spawn, which is how the
 * multi-call flows below are expressed.
 */

const CLI = join(dirname(fileURLToPath(import.meta.url)), 'cli-main.ts');
const SPAWN_TIMEOUT_MS = slow(25_000);
const TEST_TIMEOUT_MS = slow(30_000);

/** An empty project folder, so the spawned CLI never adopts the developer's real repo/transcript. */
const ISOLATED_ROOT = mkdtempSync(join(tmpdir(), 'harness-triage-root-'));
mkdirSync(join(ISOLATED_ROOT, '.guide'), { recursive: true });

function writeSeed(tasks: unknown[]): string {
  const dir = mkdtempSync(join(tmpdir(), 'harness-triage-seed-'));
  const path = join(dir, 'seed.json');
  writeFileSync(path, JSON.stringify(tasks));
  return path;
}

function run(argv: string[], seed?: unknown[]) {
  return spawnSync('bun', [CLI, ...argv], {
    encoding: 'utf8',
    timeout: SPAWN_TIMEOUT_MS,
    env: {
      ...process.env,
      GUIDE_ENGINE: 'mem',
      GUIDE_EMBEDDER: 'zero',
      GUIDE_PROJECT_ROOT: ISOLATED_ROOT,
      ...(seed ? { GUIDE_SEED: writeSeed(seed) } : {}),
    },
  });
}

const step = (requests: string[], seed?: unknown[]) => run(['step', ...requests], seed);

interface DumpedMessage {
  id: string;
  text: string;
  processed_at?: string;
  addressed_at?: string;
  triage_started_at?: string;
  duplicate_of?: string;
}

function messagesFrom(stdout: string): DumpedMessage[] {
  const line = stdout.split('\n').find(l => l.startsWith('MESSAGES_JSON:'));
  if (!line) throw new Error(`no MESSAGES_JSON line in stdout:\n${stdout}`);
  return JSON.parse(line.slice('MESSAGES_JSON:'.length)) as DumpedMessage[];
}

function message(stdout: string, sid: string): DumpedMessage {
  const found = messagesFrom(stdout).find(m => m.id === `message:${sid}`);
  if (!found) throw new Error(`no message:${sid} in dump:\n${stdout}`);
  return found;
}

const CARRIER = { title: 'Seed carrier task', summary: 'carries unlinked messages' };

/** Three queued messages, oldest first — the fan-out situation, spawned deliberately. */
const THREE_QUEUED = [
  {
    ...CARRIER,
    fixedMessages: [
      { id: 'msgfirst01', text: 'the oldest ask, and the head' },
      { id: 'msgsecond02', text: 'the middle ask, waiting its turn' },
      { id: 'msgthird003', text: 'the newest ask, what this worker was briefed on' },
    ],
  },
];

describe('triage: a message that is not the queue head', () => {
  it(
    'opens a digit-leading HEAD pinned in its bracketed record form, message:⟨1…⟩',
    () => {
      const result = step(
        ['{"page":"triage","message":"message:⟨1msghead01⟩","role":"triage"}'],
        [{ ...CARRIER, fixedMessages: [{ id: '1msghead01', text: 'the head, id starts with a digit' }] }],
      );

      expect(result.stdout).not.toContain('NOT open');
      expect(message(result.stdout ?? '', '⟨1msghead01⟩').triage_started_at).toBeDefined();
    },
    TEST_TIMEOUT_MS,
  );

  it(
    'answers a non-head UNPROCESSED message with a non-error page naming the head and a recording exit',
    () => {
      const result = step(
        ['{"page":"triage","message":"msgthird003","role":"triage"}'],
        THREE_QUEUED,
      );

      // (b) of the done-when: a NON-ERROR page, not exit 1.
      expect(result.status).toBe(0);
      expect(result.stdout).toContain('msgfirst01');
      // The recording exit is offered by name.
      expect(result.stdout).toContain('covered_by');
      // Reading the page must not consume or check out anything — neither the named message
      // nor the head.
      const third = message(result.stdout ?? '', 'msgthird003');
      expect(third.processed_at).toBeUndefined();
      expect(third.addressed_at).toBeUndefined();
      expect(third.triage_started_at).toBeUndefined();
      expect(message(result.stdout ?? '', 'msgfirst01').triage_started_at).toBeUndefined();
    },
    TEST_TIMEOUT_MS,
  );

  it(
    'the recording exit lands: covered_by marks the non-head message processed and links it',
    () => {
      const result = step(
        [
          '{"page":"triage","message":"msgthird003","covered_by":"msgfirst01","role":"triage"}',
          '{"page":"chain","message":"msgthird003","role":"triage"}',
        ],
        THREE_QUEUED,
      );

      expect(result.status).toBe(0);
      const third = message(result.stdout ?? '', 'msgthird003');
      // The effect is VISIBLE afterwards — processed, addressed, and linked to what covers it.
      expect(third.processed_at).toBeDefined();
      expect(third.addressed_at).toBeDefined();
      expect(third.duplicate_of).toBe('message:msgfirst01');
      // `chain` reports it as dispositioned, not UNPROCESSED, and says WHAT it repeats.
      expect(result.stdout).toContain('● current [addressed]');
      expect(result.stdout).toContain('repeats: msg:msgfirst01');
      // The head is untouched — the recording exit never advances or claims the queue.
      const head = message(result.stdout ?? '', 'msgfirst01');
      expect(head.processed_at).toBeUndefined();
      expect(head.triage_started_at).toBeUndefined();
    },
    TEST_TIMEOUT_MS,
  );

  it(
    'covered_by refuses a target that does not exist, and writes nothing',
    () => {
      const result = step(
        ['{"page":"triage","message":"msgthird003","covered_by":"nosuchmsg99","role":"triage"}'],
        THREE_QUEUED,
      );
      expect(result.status).toBe(1);
      expect(result.stdout).toContain('nosuchmsg99');
      const third = message(result.stdout ?? '', 'msgthird003');
      expect(third.processed_at).toBeUndefined();
      expect(third.addressed_at).toBeUndefined();
    },
    TEST_TIMEOUT_MS,
  );

  /** One message already OUT of the queue, two still in it — what a worker returning from a long
   *  analysis to a message a sibling finished underneath it is looking at. */
  const ONE_DONE_TWO_QUEUED = [
    {
      ...CARRIER,
      fixedMessages: [
        { id: 'msgdone0001', text: 'the ask a sibling worker already finished', processed: true },
        { id: 'msgfirst01', text: 'the oldest ask still queued, and the head' },
        { id: 'msgsecond02', text: 'the middle ask, waiting its turn' },
      ],
    },
  ];

  it(
    'an ALREADY-PROCESSED message is told so, is not confused with not-yet-your-turn, and is not re-consumed',
    () => {
      // ONE request: the payload that read as "the refusal ate my message" (note dx2387d2),
      // arriving after the message it names had left the queue.
      const result = step(
        ['{"page":"triage","message":"msgdone0001","acs":["something"],"role":"triage"}'],
        ONE_DONE_TWO_QUEUED,
      );

      expect(result.status).toBe(1);
      // Says WHICH of the three things happened.
      expect(result.stdout).toContain('already');
      // ...and must NOT steer the reader onto the head, which is another worker's item.
      expect(result.stdout).not.toContain('current head is');
      expect(result.stdout).not.toContain('{"page":"triage","message":"msgfirst01"');
      // THE PRIORITY REGRESSION (note dx2387d2): the refusal neither advances the queue nor
      // checks the head out. Asserted on the ROWS — the wording alone stayed green while the
      // rows were reported destroyed.
      const head = message(result.stdout ?? '', 'msgfirst01');
      expect(head.triage_started_at).toBeUndefined();
      expect(head.processed_at).toBeUndefined();
      expect(head.addressed_at).toBeUndefined();
    },
    TEST_TIMEOUT_MS,
  );

  it(
    'a finisher on a message that already completed reports the work LANDED, on exit 0',
    () => {
      // The documented follow-up the page itself prints, arriving after the message completed.
      const result = step(
        ['{"page":"triage","message":"msgdone0001","triage":"done","role":"triage"}'],
        ONE_DONE_TWO_QUEUED,
      );
      expect(result.status).toBe(0);
      expect(result.stdout).toContain('already');
      expect(result.stdout).not.toContain('is wrong');
    },
    TEST_TIMEOUT_MS,
  );

  it(
    'a message id nobody ever recorded is named as unknown, not as a wrong turn',
    () => {
      const result = step(
        ['{"page":"triage","message":"neverexisted","acs":["x"],"role":"triage"}'],
        THREE_QUEUED,
      );
      expect(result.status).toBe(1);
      expect(result.stdout).toContain('neverexisted');
      expect(result.stdout).toContain('no message');
      expect(message(result.stdout ?? '', 'msgfirst01').processed_at).toBeUndefined();
    },
    TEST_TIMEOUT_MS,
  );

  /**
   * A RECORD-PREFIXED pin names the same message (task mmaklspqpjb4auw8b2iv, OBSERVED live
   * 2026-09-16). Harness briefs print message ids as `msg:<id>` and the db prints them as
   * `message:<id>`, so both forms are sent verbatim — and before the fix the head comparison in
   * `runTriage` was against the BARE sid, so a prefixed head fell through to the off-head answer,
   * which resolved the prefix anyway and printed a page naming the same id as the head AND as
   * still waiting for itself. These assert the PREFIXED form takes the same head-checkout path
   * the bare one does, on the rows as well as the words.
   */
  for (const pin of ['message:msgfirst01', 'msg:msgfirst01']) {
    it(
      `checks the head out normally when it is pinned as "${pin}"`,
      () => {
        const result = step([`{"page":"triage","message":"${pin}","role":"triage"}`], THREE_QUEUED);

        expect(result.status).toBe(0);
        // The head was really OPENED: its body is on the page and the heartbeat is stamped.
        expect(result.stdout).toContain('the oldest ask, and the head');
        expect(message(result.stdout ?? '', 'msgfirst01').triage_started_at).toBeDefined();
        // ...and NOT sent down the not-your-turn branch, which is the self-contradiction.
        expect(result.stdout).not.toContain('is NOT open');
      },
      TEST_TIMEOUT_MS,
    );
  }

  it(
    'a prefixed NON-head pin still gets the non-head page, not an unknown-message refusal',
    () => {
      const result = step(
        ['{"page":"triage","message":"message:msgthird003","role":"triage"}'],
        THREE_QUEUED,
      );
      expect(result.status).toBe(0);
      expect(result.stdout).toContain('covered_by');
      expect(result.stdout).toContain('is NOT open');
      expect(message(result.stdout ?? '', 'msgthird003').triage_started_at).toBeUndefined();
    },
    TEST_TIMEOUT_MS,
  );
});

describe('capture: EVERY message is real work, including a verbatim repeat', () => {
  /** Long enough that the retired 60-character dedupe floor would have collapsed it. */
  const PASTE = [
    'Found NONE for field chatUnread',
    '  at surrealdb.mjs:6340',
    '  at service.ts:86',
    '  at service.ts:170',
    '  at state.ts:83',
  ].join('\n');

  /** The already-queued original. Seeds are applied inside the same connection the command then
   *  uses, so one spawn holds both the original and the re-paste. */
  const ALREADY_QUEUED = [{ ...CARRIER, fixedMessages: [{ id: 'msgpaste001', text: PASTE }] }];

  /**
   * USER RULING, 2026-09-20 (task ldc6lx9zrguiyvkbdo3i, option (a)). Capture used to collapse a
   * verbatim repeat of 60+ characters from the same author: the row was written, linked with
   * `duplicate_of` and dispositioned, so the queue depth did not grow. Measured against the live
   * store, that rule could not tell a sweep race (one sentence 9 times in 64 seconds) from a
   * genuine re-ask (the same words 57 minutes, 3.5 hours and 6.8 hours later) or from the
   * autonomous loop's own timer prompt, which is verbatim every tick — and the two mistakes do
   * not cost the same: a duplicated queue item is one triage call, a swallowed re-ask is the user
   * being answered never.
   */
  it(
    'a re-paste is its own queue item — nothing is linked and nothing is dispositioned',
    () => {
      const result = run(['capture-message', PASTE], ALREADY_QUEUED);
      expect(result.status).toBe(0);
      expect(result.stdout).toContain('captured');
      expect(result.stdout).not.toContain('not queued again');

      const rows = messagesFrom(result.stdout ?? '');
      const copy = rows.find(m => m.id !== 'message:msgpaste001' && m.text === PASTE);
      expect(copy).toBeDefined();
      expect(copy!.duplicate_of).toBeUndefined();
      expect(copy!.processed_at).toBeUndefined();
      // BOTH are queued: the original still carries its own work, the repeat is work in its own
      // right, and it is a triage run — not the capture door — that may decide otherwise.
      const queued = rows.filter(m => m.processed_at === undefined).map(m => m.id);
      expect(queued).toContain('message:msgpaste001');
      expect(queued).toContain(copy!.id);
    },
    TEST_TIMEOUT_MS,
  );

  it(
    'a SHORT identical answer is queued too — "yes" twice can answer two different questions',
    () => {
      const result = run(
        ['capture-message', 'yes'],
        [{ ...CARRIER, fixedMessages: [{ id: 'msgshort001', text: 'yes' }] }],
      );
      expect(result.status).toBe(0);
      const rows = messagesFrom(result.stdout ?? '');
      const copy = rows.find(m => m.id !== 'message:msgshort001' && m.text === 'yes');
      expect(copy).toBeDefined();
      expect(copy!.duplicate_of).toBeUndefined();
      expect(copy!.processed_at).toBeUndefined();
    },
    TEST_TIMEOUT_MS,
  );
});
