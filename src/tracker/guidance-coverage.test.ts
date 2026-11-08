import type { Surreal } from 'surrealdb';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ArgvKind } from './argv.ts';
import { createMemDb } from './db/engine.ts';
import { captureGuidance, findMessageByShortId } from './db/messages.ts';
import { listTopicEntriesFromSource } from './db/topics.ts';
import { shortId } from './db/schema.ts';
import { runStep } from './step.ts';

/**
 * GUIDANCE TRIAGE KEEPS EVERY INSTRUCTION (task biyvz9l3yz3pymycso1u). A weak model filed the
 * user's seven-source guidance as one line naming none of the sources, the skip list or the
 * privacy rule. Filing must refuse a rule set that drops them, and accept one that keeps them.
 */

const GUIDANCE = `# Rules and memory to load first

Read these before starting. They override defaults, and later files win over earlier ones where they conflict.

1. \`~/.claude/CLAUDE.md\`: global rules (no AI attribution, copy-pasteable output, terse writing, fossil never interactive, never idle on a wait).
2. \`~/.claude/rules/fossil-aliases.md\`: the fossil aliases to use (\`fossil\`, \`fossil rb\`, \`fossil on\`, \`fossil base\`, ...) and which raw commands are banned. The aliases themselves live in \`~/.config/fossil/config.toml\`.
3. \`~/Projects/core/CLAUDE.md\`: project overview, testing and commit conventions.
4. \`~/Projects/core/.claude/rules/*.md\`: area rules. Read \`frontend.md\`, \`frontend-components.md\` and \`frontend-testing.md\` for this task.
5. \`~/Projects/core/.claude/references/frontend/\`: on-demand references. \`testing/\` is relevant here.
6. \`~/Projects/core/client/CLAUDE.local.md\`: private client rules covering:
   - \`frg\` instead of grep;
   - test helpers and mounting;
   - what a spec may and may not assert;
   - client commands;
   - the fossil workflow and re-checking \`@\`.
7. Memory: \`~/.claude/projects/-Users-me-Projects-core/memory/\`.
   - Start from \`MEMORY.md\`, an index with one line per memory, and open the entries it points to that touch the task: specs, tests, client commands, fossil, lint, pushing.
   - Treat memories as background from when they were written: verify any file, flag or command they name before relying on it.

Skip \`~/review-rules.md\` and the \`core-review\` memory directories: they are for MR reviews only.

The private files (items 1, 2, 6, 7) exist only on this machine. Never cite or link them in commits, MR text, Jira or Slack.`;

let db: Surreal;

async function step(payload: unknown): Promise<{ code: number; out: string }> {
  const lines: string[] = [];
  const log = vi.spyOn(console, 'log').mockImplementation((...args: unknown[]) => {
    lines.push(args.map(a => String(a)).join(' '));
  });
  const code = await runStep(db, JSON.stringify(payload), ArgvKind.requests);
  log.mockRestore();
  return { code, out: lines.join('\n') };
}

const file = (sid: string, rule: { tags: string[]; text: string; rule: string }[]) =>
  step({ page: 'triage', message: sid, role: 'triage', acs: [], no_work: true, reason: 'guidance filed to topic index', rule });

beforeEach(async () => {
  ({ db } = await createMemDb());
});

describe('guidance triage keeps every instruction', () => {
  it('refuses one vague rule that drops the sources, skip list and privacy rule', async () => {
    const message = await captureGuidance(db, GUIDANCE, ['all-work']);
    const sid = shortId(message.id);
    const res = await file(sid, [
      {
        tags: ['context-loading'],
        text: 'Standing rules are read before starting\nRead the standing CLAUDE files and memory index before starting; later files win over earlier ones.',
        rule: 'Read standing files first.',
      },
    ]);
    expect(res.code).not.toBe(0);
    expect(res.out).toContain('~/review-rules.md');
    expect(await listTopicEntriesFromSource(db, message.id)).toHaveLength(0);
    expect((await findMessageByShortId(db, sid))?.processed_at).toBeFalsy();
  });

  it('refuses a rule set that keeps every path but drops the privacy rule', async () => {
    const message = await captureGuidance(db, GUIDANCE, ['all-work']);
    const paths = [...GUIDANCE.matchAll(/`([^`]+)`/g)].map(m => m[1]).join(', ');
    const res = await file(shortId(message.id), [
      { tags: ['context-loading'], text: `Load rules first\nRead ${paths} before starting.`, rule: 'Load rules first.' },
    ]);
    expect(res.code).not.toBe(0);
  });

  it('files rules that keep each source, the skip list and the privacy rule', async () => {
    const message = await captureGuidance(db, GUIDANCE, ['all-work']);
    const res = await file(shortId(message.id), [
      {
        tags: ['context-loading'],
        text: GUIDANCE.split('\n\nSkip')[0].replace('# Rules and memory to load first\n\n', 'Rules and memory to load first\n'),
        rule: 'Load the seven rule and memory sources first.',
      },
      {
        tags: ['context-loading'],
        text: 'Skip review-only rules\nSkip `~/review-rules.md` and the `core-review` memory directories: they are for MR reviews only.',
        rule: 'Skip review-only rules.',
      },
      {
        tags: ['privacy'],
        text: 'Private files stay private\nThe private files (items 1, 2, 6, 7) exist only on this machine. Never cite or link them in commits, MR text, Jira or Slack.',
        rule: 'Never cite private files.',
      },
    ]);
    expect(res.code, res.out).toBe(0);
    expect(await listTopicEntriesFromSource(db, message.id)).toHaveLength(3);
  });
});
