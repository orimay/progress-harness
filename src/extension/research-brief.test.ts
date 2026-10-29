import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

/** Parents learn research children from their brief: read-only questions go to a research run,
 * work that edits goes to a child task. */
const harness = readFileSync(join(__dirname, 'harness.ts'), 'utf8');
const workerMd = readFileSync(join(__dirname, '..', 'agents', 'guide-worker.md'), 'utf8');

describe('research children in the task brief', () => {
  for (const [name, text] of [['harness brief', harness], ['guide-worker.md', workerMd]] as const) {
    it(`${name} splits read-only investigation from edits`, () => {
      expect(text).toContain('read-only investigation → RESEARCH CHILD');
      expect(text).toContain('work that edits → CHILD TASK');
      expect(text).not.toContain('Would-be subagent briefs become CHILD TASKS');
    });

    it(`${name} teaches the research page: spawn, context, skills, parallel, read, caps`, () => {
      expect(text).toContain('{"page":"research","task":"<id>","question":');
      expect(text).toContain('sees ONLY what you hand it');
      expect(text).toContain('"skills"');
      expect(text).toContain('keep working');
      expect(text).toContain('"id":"<rid>"');
      expect(text).toContain('3 running per task, 5 per run');
    });
  }
});
