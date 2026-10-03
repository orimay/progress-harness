import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

/**
 * A TASK WORKER EDITS WITH THE EDIT TOOL. Msg 6iav0l36: 238 python3-heredoc edits against 40 Edit
 * calls, each repeating the whole old and new text. Source-reading shape, because `harness.ts`
 * imports `vscode`.
 */
const harness = readFileSync(join(import.meta.dirname, 'harness.ts'), 'utf8');

describe('the task worker brief prefers Edit over heredoc edits', () => {
  const rule = /const editRule =([\s\S]*?);\n/.exec(harness)?.[1] ?? '';

  it('names the Edit tool and the python3 heredoc it replaces', () => {
    expect(rule).toContain('EDIT FILES WITH Edit TOOL');
    expect(rule).toContain('not python3/sed heredoc');
  });

  it('is in the fresh and resume task briefs only', () => {
    expect(harness.match(/^\s+editRule,$/gm)?.length).toBe(2);
  });
});
