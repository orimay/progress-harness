import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

/**
 * USER REPORT, 2026-10-03: "Something went wrong — task "17qjb2txsj0j8g9rt1c1" not found in the
 * tracker at <other folder>". The answer was typed on one folder's board, the board switched
 * folders, and the host ran `{"page":"answer"}` against the folder active then, whose store
 * lacks the task. `index.ts` imports `vscode`, so the handler is pinned at source, as
 * `capture-intent.test.ts` pins `createTask`.
 */
describe('parkAnswer -> the folder the answer was typed in', () => {
  const src = readFileSync(join(import.meta.dirname, 'index.ts'), 'utf8');
  const body = (start: string, end: string) => src.slice(src.indexOf(start), src.indexOf(end, src.indexOf(start)));

  it('resolves the folder from the intent, not the active one', () => {
    const handled = body("case 'parkAnswer': {", "case 'parkTask':");
    expect(handled).toContain('sessions.get(msg.root)');
    expect(handled).toContain('parkAnswer(target, msg.taskId, msg.questionId, msg.answer, msg.attachments ?? [])');
  });

  it('runs the answer page in that folder, and reads only that folder', () => {
    const fn = body('async function parkAnswer(', '\n}\n');
    expect(fn).toContain("runGuide(['step', payload], { root: s.root, timeoutMs: 30_000 })");
    expect(fn).toContain('throw new TaskNotFound(taskId)');
    expect(fn).not.toContain('activeSession()');
  });

  it('records a files-only answer as the names of its files', () => {
    const fn = body('async function parkAnswer(', '\n}\n');
    expect(fn).toContain('answer: answerWords(answer, attachments)');
  });

  it('marks a task the tracker does not hold, so the board keeps it off the banner', () => {
    const handled = body('async function handleIntent(', '\n}\n');
    expect(handled).toContain("type: 'intentFailed', id: msg.id, message, taskGone: true");
  });
});
