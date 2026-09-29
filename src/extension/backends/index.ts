/** Every agent CLI the harness can run, and the lookups the rest of the extension goes through. */
import { accessSync, constants } from 'fs';
import type { Profile } from '../../shared/protocol.ts';
import { resolveExecutable } from '../exec.ts';
import { claudeBackend } from './claude.ts';
import { opencodeBackend } from './opencode.ts';
import type { AgentBackend, RunSpec, SpawnCommand } from './types.ts';

export type {
  AgentBackend,
  NewSession,
  RunSpec,
  SessionRecord,
  SpawnCommand,
  StoreQuery,
  TranscriptQuery,
} from './types.ts';

/** Adding a CLI: one file implementing `AgentBackend`, one entry here. The first is the default. */
export const BACKENDS: readonly AgentBackend[] = [claudeBackend, opencodeBackend];

/** The backend with this id; the default one for an id nothing implements. */
export function backendOf(id: string | undefined): AgentBackend {
  return BACKENDS.find(b => b.id === id) ?? BACKENDS[0]!;
}

export const backendFor = (profile: Pick<Profile, 'backend'>): AgentBackend => backendOf(profile.backend);

/** Binary paths the user picked (`progressHarness.<id>Bin`), by backend id. */
let configuredBins: Record<string, string> = {};

export function setConfiguredBins(bins: Record<string, string>): void {
  configuredBins = bins;
}

/**
 * Where this CLI's binary is, or null when it is not installed. A picked path first, while it still
 * runs; then a lookup that does not trust the spawn's PATH — an extension host that inherited a
 * sandbox-thinned one (no ~/.local/bin) would fail every run with an async ENOENT.
 */
export function findBin(b: AgentBackend): null | string {
  const picked = configuredBins[b.id];
  if (picked) {
    try {
      accessSync(picked, constants.X_OK);
      return picked;
    } catch {
      // The picked path vanished: fall back to the lookup.
    }
  }
  return resolveExecutable(b.binName) ?? (b.binEnv ? process.env[b.binEnv] : undefined) ?? null;
}

/** What to spawn: the binary found, else its bare name, left to PATH. */
export const backendBin = (b: AgentBackend): string => findBin(b) ?? b.binName;

/** The backend a recorded command line was spawned as. */
export function backendOfCommand(command: string): AgentBackend {
  const name = command.split('/').pop();
  return BACKENDS.find(b => b.binName === name) ?? BACKENDS[0]!;
}

/** `run` spelled for its profile's CLI. */
export function runCommand(run: RunSpec): SpawnCommand {
  const b = backendFor(run.profile);
  return b.command(run, backendBin(b));
}
