/**
 * A VALIDATOR CANNOT CHECK A SPAWN-ENV FIX FROM A WINDOW THAT HAS NOT LOADED IT. `opencodeSpawnEnv()`
 * is the env the harness hands every opencode worker, so a task that changes it is proven only by a
 * worker this window spawns — and this window spawns with the bundle it loaded at start, not the one
 * `npm run build` wrote since. Three validate runs on task hghpdwawycngbuj6yo8r (2026-09-30) replayed
 * `opencode run` by hand, setting the env themselves, and each came back with nothing and no word
 * that the window predated the fix.
 */
import { statSync } from 'node:fs';

/** When this extension host started, epoch ms. The host is a Node process: its own uptime says. */
export const HOST_STARTED_AT = Date.now() - process.uptime() * 1000;

/** The parts of a task row that say what it is about. */
export interface TaskSubject {
  title?: string;
  summary?: string;
  verify?: string;
  original?: string;
  acs?: string[];
  files?: string[];
  work_log?: string[];
  dx_notes?: string;
}

const SPAWN_ENV = 'opencodeSpawnEnv';

/**
 * Why no validator should start on this task now, or null. Holds only a task whose subject names
 * `opencodeSpawnEnv`, and only while `bundle` on disk is newer than the host that loaded it. An
 * unreadable bundle is not a reason to hold: nothing says it is newer.
 */
export function staleSpawnEnvHold(
  task: null | TaskSubject,
  bundle: string,
  hostStartedAt = HOST_STARTED_AT,
): null | string {
  if (!task) return null;
  const text = [
    task.title,
    task.summary,
    task.verify,
    task.original,
    task.dx_notes,
    ...(task.acs ?? []),
    ...(task.files ?? []),
    ...(task.work_log ?? []),
  ].join('\n');
  if (!text.includes(SPAWN_ENV)) return null;
  let built: number;
  try {
    built = statSync(bundle).mtimeMs;
  } catch {
    return null;
  }
  if (built <= hostStartedAt) return null;
  return `holding the next validator: its task changes ${SPAWN_ENV}(), and ${bundle} was rebuilt at ${new Date(built).toISOString()}, after this window loaded it at ${new Date(hostStartedAt).toISOString()} — a validator started now would spawn with the old env. Run Developer: Reload Window`;
}
