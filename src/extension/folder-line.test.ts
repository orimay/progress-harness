import { describe, expect, it } from 'vitest';
import { folderLine } from './harness.ts';

/**
 * The worker brief says the folder it runs in is what the work is about, so a parent CLAUDE.md
 * that speaks of the harness is not read as the subject (`fjnij8v89hh6c57c0b8u`).
 */
describe('folderLine', () => {
  it('names the folder as the subject and parent CLAUDE.md harness rules as the tool', () => {
    const line = folderLine('/p/apps/notes-app');
    expect(line).toContain('Already in /p/apps/notes-app.');
    expect(line).toContain('every task and message here is about code under /p/apps/notes-app');
    expect(line).toContain('parent CLAUDE.md files describe the tool you run, not the app you work on');
  });

  it('scopes every user rule to the folder, a commit rule included', () => {
    const line = folderLine('/p/apps/notes-app');
    expect(line).toContain('USER RULES COVER THIS FOLDER ONLY');
    expect(line).toContain('"commit" means commit files under /p/apps/notes-app, never files elsewhere');
  });
});
