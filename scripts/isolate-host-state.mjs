// Import FIRST from any script that loads the built bundle and calls `activate()`.
//
// Activation's recovery pass reads the host-shared registry (`workers.json`, `judges.json`) and
// treats every claim not minted by THIS process as a dead window's: it releases the task, signals
// the pid. Run against the real registry, a smoke does that to the live window's running workers.
// Pointing `PROGRESS_HARNESS_STATE_DIR` at a fresh temp dir gives the script a registry of its own;
// `hostStateDir()` in `src/extension/worker-registry.ts` reads it. Folder ownership stays shared on
// purpose — see `ownerPath()` in `src/extension/folder-ownership.ts`.
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

export const HOST_STATE_DIR = mkdtempSync(join(tmpdir(), 'ph-host-state-'));
process.env.PROGRESS_HARNESS_STATE_DIR = HOST_STATE_DIR;
