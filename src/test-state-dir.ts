import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

/** faketest setup file: every test file gets its own host state dir, so nothing the suite registers
 *  (or any CLI it spawns, which inherits the env) lands in the real window's `workers.json`. */
process.env.PROGRESS_HARNESS_STATE_DIR = mkdtempSync(join(tmpdir(), 'ph-test-state-'));
/** Heavy-check slot (tracker/heavy-slot.ts) per test file too: a suite's checks never queue behind real ones. */
process.env.GUIDE_HEAVY_SLOT_DIR = join(process.env.PROGRESS_HARNESS_STATE_DIR, 'heavy-checks');
