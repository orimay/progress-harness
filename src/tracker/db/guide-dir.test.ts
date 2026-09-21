import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  clearStopRequest,
  createGuideDir,
  ensureGuideDir,
  guideDirCreationAllowed,
  GuideDirMissingError,
  guideDirPath,
  hasGuideDir,
  requestStop,
  setGuideDirCreation,
  stopRequested,
  stopRequestPath,
} from './guide-dir.ts';

/**
 * THE INTERLOCK that makes "opening the board creates nothing" true.
 *
 * `ensureGuideDir` is reached from the daemon open, the namespace/port registry, the presence
 * stamp and the transcript sweep — so before this gate existed, merely POINTING the runtime at a
 * folder created `.guide/` in it. In the CLI that is correct (you ran a command there). In the
 * extension it is not: the panel opens on whatever folder the window happens to have, and eleven
 * empty trackers in this monorepo are what that cost.
 *
 * Default OPEN so the CLI is unchanged; the extension host closes it at activation and only
 * `createGuideDir` may create while it is closed.
 */
describe('guide-dir creation gate', () => {
  let base: string;

  beforeEach(() => {
    base = mkdtempSync(join(tmpdir(), 'ph-guide-dir-'));
  });

  afterEach(() => {
    setGuideDirCreation(true);
    rmSync(base, { recursive: true, force: true });
  });

  it('defaults to allowing creation, so the CLI behaves exactly as before', () => {
    expect(guideDirCreationAllowed()).toBe(true);
    const dir = ensureGuideDir(base);
    expect(dir).toBe(join(base, '.guide'));
    expect(existsSync(dir)).toBe(true);
    expect(readFileSync(join(dir, '.gitignore'), 'utf8')).toBe('*\n');
  });

  it('refuses to create once the gate is closed, and creates nothing on the way out', () => {
    setGuideDirCreation(false);
    expect(() => ensureGuideDir(base)).toThrow(GuideDirMissingError);
    expect(existsSync(join(base, '.guide'))).toBe(false);
  });

  it('names the folder it refused, so the message is actionable', () => {
    setGuideDirCreation(false);
    try {
      ensureGuideDir(base);
      expect.unreachable('ensureGuideDir must throw while the gate is closed');
    } catch (err) {
      expect(err).toBeInstanceOf(GuideDirMissingError);
      expect((err as GuideDirMissingError).root).toBe(base);
      expect((err as Error).message).toContain(base);
    }
  });

  it('still serves an EXISTING tracker while the gate is closed', () => {
    createGuideDir(base);
    setGuideDirCreation(false);
    expect(ensureGuideDir(base)).toBe(join(base, '.guide'));
  });

  it('lets createGuideDir create even while the gate is closed — the explicit ask', () => {
    setGuideDirCreation(false);
    const dir = createGuideDir(base);
    expect(existsSync(dir)).toBe(true);
    expect(readFileSync(join(dir, '.gitignore'), 'utf8')).toBe('*\n');
    // Idempotent: asking twice is not an error and does not rewrite the ignore file.
    expect(createGuideDir(base)).toBe(dir);
  });

  it('resolves and probes a path without creating anything', () => {
    expect(guideDirPath(base)).toBe(join(base, '.guide'));
    expect(hasGuideDir(base)).toBe(false);
    expect(existsSync(join(base, '.guide'))).toBe(false);
    createGuideDir(base);
    expect(hasGuideDir(base)).toBe(true);
  });
});

/**
 * THE GRACEFUL STOP — "stop both lanes after they are done with the current triage/task, to stop
 * safe in between runs". A file rather than a row, so the switch still works when the daemon is
 * the thing that is wedged, and so the per-turn hook path reads it without a round trip.
 */
describe('the graceful-stop sentinel', () => {
  let root: string;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'guide-stop-'));
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  it('is absent until it is requested, and readable the moment it is', () => {
    expect(stopRequested(root)).toBe(false);
    requestStop(root);
    expect(stopRequested(root)).toBe(true);
    expect(existsSync(stopRequestPath(root))).toBe(true);
  });

  it('is clearable, and clearing an absent one is a no-op rather than a throw', () => {
    requestStop(root);
    clearStopRequest(root);
    expect(stopRequested(root)).toBe(false);
    expect(() => {
      clearStopRequest(root);
    }).not.toThrow();
    expect(stopRequested(root)).toBe(false);
  });

  it('records the request in a folder that has no tracker yet', () => {
    // The state a stop button is most often reached for: nothing is answering. Recording the
    // request must not need a daemon, a namespace or a connection.
    requestStop(root);
    expect(stopRequested(root)).toBe(true);
  });
});
