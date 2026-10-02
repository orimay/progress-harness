import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

// No `GUIDE_EMBEDDER`: this file reads `cli-main.ts` as source and never spawns it.

/**
 * A SOURCE guard on the standalone entry, because nothing else can catch this one.
 *
 * `cli-main.ts` is what `dist/guide-cli.cjs` is built from — the binary every agent subprocess
 * worker reaches through its `guide` PATH shim. It used to set `CLI.stdin = stdinFrom('')`, the
 * test-only empty sink, which typechecks perfectly and passes every in-process suite (those inject
 * their own stdin through `TrackerRuntime`) while making `guide step -` read NOTHING in production:
 * measured 2026-09-17 on task 1gh5ars2faofk435fn6m, a heredoc payload came back as the default work
 * page at exit 0 and the write was gone. Only the built binary shows the defect, so the check that
 * fits in a unit suite is on the source line.
 */
describe('the standalone CLI entry reads the real process stdin', () => {
  const source = readFileSync(join(import.meta.dirname, 'cli-main.ts'), 'utf8');

  it('assigns CLI.stdin from process.stdin', () => {
    expect(source).toContain('CLI.stdin = process.stdin');
  });

  it('never ASSIGNS CLI.stdin from the test-only stdinFrom sink', () => {
    // The assignment, not the word — the docblock above the fix names `stdinFrom` on purpose.
    expect(source).not.toMatch(/CLI\.stdin\s*=\s*stdinFrom/);
  });
});
