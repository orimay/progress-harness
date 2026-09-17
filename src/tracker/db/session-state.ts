import type { Surreal } from 'surrealdb';
import { existsSync, readdirSync, rmSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { RecordId } from 'surrealdb';

/**
 * Per-session machinery state — rows in the tracker, not files in `.guide/`.
 *
 * Every counter the hooks keep is written by one short-lived process and read by another: a Stop,
 * a tool call and a user turn are three separate `bash` invocations with no shared memory, so the
 * budget one stop spends has to survive until the next one reads it. That has always been true;
 * what changed is WHERE it survives. It used to be one tiny file per session per counter dropped
 * into `.guide/` — measured 2026-08-14, 182 entries, 171 of them counters, most a single byte —
 * and later one directory per session holding the same files. The user's question was the obvious
 * one: `.guide/db` is already a real database sitting right beside them, so why is any of this a
 * file at all. It no longer is.
 *
 * The record id IS the key: `session_state:[<scope>, <key>]`. Storing scope and key as fields as
 * well would let them drift from the id they are supposed to describe, and an array record id is
 * the native way to say "this row is that pair". `value` is always a string, exactly what the
 * files held — the callers that want a number parse it, the same way they parsed `cat`.
 *
 * `scope` is the SESSION id for everything the hooks keep. The one exception is the transcript
 * sweep's dedupe set, whose scope is the transcript basename: guide-cli is handed a transcript
 * path and never a session id, and a resumed or forked session that keeps its own transcript must
 * keep its own set.
 *
 * The hooks do NOT go through this module. They are `bash`, they cannot import it, and spawning
 * guide-cli to read one integer costs ~1.6s where the whole point is that a `PreToolUse` hook
 * costs nothing. They speak to the same daemon over its HTTP `/sql` endpoint with one `curl`
 * (~4ms) — see `plugins/progress-guide/hooks/state.sh`, which documents that this file is the
 * schema it mirrors.
 */

/** How long a scope's rows survive without being written. Mirrors the seven days the file sweep
 * used, and is safe for the same reason: every counter is only ever compared between two stops of
 * the SAME session, so an evicted scope resumes from zero — exactly what a real user turn writes. */
export const SESSION_STATE_TTL_MS = 7 * 24 * 60 * 60 * 1000;

function key(scope: string, name: string): RecordId<'session_state'> {
  return new RecordId('session_state', [scope, name]);
}

/** One stored value, or '' when nothing has written it (the missing-file case). */
export async function readSessionState(db: Surreal, scope: string, name: string): Promise<string> {
  const [rows] = await db.query<[string[]]>('SELECT VALUE value FROM $id', {
    id: key(scope, name),
  });
  return rows?.[0] ?? '';
}

/** Write a value, stamping the freshness eviction reads. The stamp is explicit rather than a
 * schema `VALUE` clause — see the DDL in schema.ts for why, and for what guards it. */
export async function writeSessionState(
  db: Surreal,
  scope: string,
  name: string,
  value: string,
): Promise<void> {
  await db.query('UPSERT $id SET value = $value, updated_at = time::now()', {
    id: key(scope, name),
    value,
  });
}

/**
 * Take a key ONCE, atomically: `true` to the caller that created it, `false` to every other.
 *
 * `writeSessionState` is an UPSERT and every read-then-write built on it is a race — two
 * processes both read "absent", both write, and both believe they were first. That race is what
 * duplicated the user's words: the transcript sweep read its swept-uuid set, and two lanes
 * sweeping the same transcript inside one window each captured the SAME entry (measured
 * 2026-09-15: one `queued_command` entry, two message rows 16s apart).
 *
 * The atomicity comes from SurrealDB, not from a check here: `CREATE` on a record id that
 * already exists raises `AlreadyExistsError` instead of overwriting (verified on @surrealdb/wasm
 * `mem://`), so the record id IS the lock. Only that error means "someone else has it" — anything
 * else is a real failure and is re-thrown, because a claim that silently reports `false` on a
 * broken connection would drop the very message it is protecting.
 */
export async function claimSessionState(
  db: Surreal,
  scope: string,
  name: string,
): Promise<boolean> {
  try {
    await db.query("CREATE $id SET value = '', updated_at = time::now()", {
      id: key(scope, name),
    });
    return true;
  } catch (error) {
    if (error instanceof Error && /already exists/i.test(error.message)) return false;
    throw error;
  }
}

/** Consume a one-shot marker: its value, and gone. The `worker-returned-task` handoff. */
export async function takeSessionState(db: Surreal, scope: string, name: string): Promise<string> {
  const [rows] = await db.query<[{ value: string }[]]>('DELETE $id RETURN BEFORE', {
    id: key(scope, name),
  });
  return rows?.[0]?.value ?? '';
}

/** Every key written under one scope, sorted. Diagnostics and tests — no flow reads by scope. */
export async function listSessionState(db: Surreal, scope: string): Promise<string[]> {
  const [rows] = await db.query<[string[]]>(
    'SELECT VALUE record::id(id)[1] FROM session_state WHERE record::id(id)[0] = $scope',
    { scope },
  );
  return (rows ?? []).slice().sort();
}

/**
 * Retire the state of scopes nothing has touched for `ttlMs`, so the table is bounded rather than
 * merely tidier. This is the whole of the eviction the files needed a `find` and an `rm -rf` for.
 * Returns how many rows went. The caller decides how often — `hooks/capture.sh` does it on a user
 * turn, the lowest-frequency hook of the set.
 */
export async function evictStaleSessionState(
  db: Surreal,
  ttlMs: number = SESSION_STATE_TTL_MS,
): Promise<number> {
  const cutoff = new Date(Date.now() - ttlMs);
  const [rows] = await db.query<[unknown[]]>(
    'DELETE session_state WHERE updated_at < $cutoff RETURN BEFORE',
    { cutoff },
  );
  return rows?.length ?? 0;
}

/** The loose-file families this table replaced, as `.guide/` globs. */
const LEGACY_PREFIXES = [
  'nonstop-askmode-',
  'nonstop-continues-',
  'nonstop-lastcounts-',
  'opencode-askmode-',
  'opencode-continues-',
  'opencode-lastcounts-',
  'pretool-scan-',
  'swept-',
  'transcript-offset-',
  'worker-continues-',
  'worker-lastcounts-',
  'worker-returned-',
];

/**
 * Remove the markers this table replaced: the loose per-session files at the top of `.guide/`, the
 * `swept-<transcript>.json` dedupe sets, and the whole `sessions/` directory the counters were
 * consolidated into just before they moved into the DB. Nothing reads any of them any more, so
 * this is deletion and not conversion — with one deliberate exception.
 *
 * `swept-<transcript>.json` IS converted, never merely deleted. `readSwept` treats an absent set
 * as "nothing swept yet", so dropping one for a transcript still on disk would re-capture every
 * queued command in it as a fresh user message — the exact loss the set exists to prevent. Each
 * one is copied into its row first; the file only goes once its contents are in the tracker.
 *
 * Idempotent by construction (it deletes what it finds), and cheap on the overwhelmingly common
 * pass where there is nothing left to find: one `readdir` of a folder holding a handful of entries.
 */
export async function migrateLegacyStateFiles(db: Surreal, root: string): Promise<number> {
  const guideDir = join(root, '.guide');
  let names: string[];
  try {
    names = readdirSync(guideDir);
  } catch {
    return 0; // no .guide yet — nothing was ever written
  }

  let removed = 0;
  for (const name of names) {
    if (!LEGACY_PREFIXES.some(prefix => name.startsWith(prefix))) continue;
    const path = join(guideDir, name);
    try {
      if (!statSync(path).isFile()) continue;
      if (name.startsWith('swept-') && name.endsWith('.json')) {
        await adoptLegacySwept(db, path, name.slice('swept-'.length, -'.json'.length));
      }
      rmSync(path, { force: true });
      removed++;
    } catch {
      // A file we cannot read or delete stays: the next connect tries again.
    }
  }

  // The intermediate layout: `.guide/sessions/<session-id>/<counter>`. Every counter in it is now
  // a row, and a counter read early is a budget starting from zero — what a user turn writes.
  const sessionsDir = join(guideDir, 'sessions');
  if (existsSync(sessionsDir)) {
    try {
      rmSync(sessionsDir, { recursive: true, force: true });
      removed++;
    } catch {
      // same as above — retried on the next connect
    }
  }
  return removed;
}

/** Carry one legacy `swept-<transcript>.json` into its row, merging rather than replacing: a
 * transcript already swept through the DB must not lose those uuids to an older file. */
async function adoptLegacySwept(db: Surreal, path: string, scope: string): Promise<void> {
  const { readFileSync } = await import('node:fs');
  const parsed: unknown = JSON.parse(readFileSync(path, 'utf8'));
  if (!Array.isArray(parsed)) return;
  const fromFile = parsed.filter((u): u is string => typeof u === 'string');
  if (fromFile.length === 0) return;
  const existing = await readSessionState(db, scope, SWEPT_KEY);
  const merged = new Set<string>(existing === '' ? [] : (JSON.parse(existing) as string[]));
  for (const uuid of fromFile) merged.add(uuid);
  await writeSessionState(db, scope, SWEPT_KEY, JSON.stringify([...merged]));
}

/** The one key whose scope is a transcript basename rather than a session id. */
export const SWEPT_KEY = 'swept';
