import { randomBytes } from 'node:crypto';
import { existsSync, linkSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { ensureGuideDir } from './guide-dir.ts';

/**
 * The two facts `.guide/` persists so this project's tracker never fights another project's for
 * a database: a stable per-project SurrealDB NAMESPACE (generated once, reused forever) and the
 * PORT its own daemon currently answers on (may move if that port is ever found occupied by
 * something that is not authorized for this namespace — see `daemon.ts`'s `resolveProjectDaemon`).
 */
const NAMESPACE_FILENAME = 'namespace';
const PORT_FILENAME = 'port';

/** The namespace every tracker created before this feature already used — a single fixed value,
 * shared by every project, because only one daemon (fixed port 27184) ever existed. A project
 * whose `.guide/db` store already exists on disk was written under this namespace, so adopting
 * anything else here would silently orphan its history the moment this feature landed. */
const LEGACY_NAMESPACE = 'agent';

function namespacePath(root: string): string {
  return join(ensureGuideDir(root), NAMESPACE_FILENAME);
}

function portPath(root: string): string {
  return join(ensureGuideDir(root), PORT_FILENAME);
}

function randomNamespace(): string {
  return `ns_${randomBytes(8).toString('hex')}`;
}

/**
 * The stable namespace this project's tracker uses, read from `.guide/namespace` — generated
 * once and never regenerated. First call for a project with a pre-existing `.guide/db` store
 * (i.e. data already written under the historical fixed-port/fixed-namespace scheme) adopts
 * `LEGACY_NAMESPACE` so that data is never orphaned; a genuinely new project gets a fresh random
 * namespace instead, so two brand-new projects can never collide on one.
 */
export function readOrCreateNamespace(root: string): string {
  const path = namespacePath(root);
  const existing = readNamespaceFile(path);
  if (existing !== undefined) return existing;

  const legacyStoreExists = existsSync(join(root, '.guide', 'db'));
  const namespace = legacyStoreExists ? LEGACY_NAMESPACE : randomNamespace();

  // Exactly ONE of N cold processes on a brand-new project publishes the namespace and the rest
  // read what it published. A plain write here was a check-then-write race, and it was the root
  // cause of the cold-start storm (task 39c1zxd3h54san633zuw): ten simultaneous first runs each
  // generated their OWN random namespace and each overwrote the file, so the lane that spawned the
  // daemon served namespace X while every other lane looked for namespace Y, found "somebody
  // else's daemon" on the port, refused to adopt it — correctly — and spawned a second writer on
  // the one surrealkv store. It also splits the project's own data across namespaces in that
  // store, which is how a tracker reads back empty.
  if (publishNamespace(path, namespace)) return namespace;

  // We lost. Theirs wins, always — it is the one the daemon may already be serving. There is no
  // correct value to invent once another lane has created the file, so wait for their contents
  // rather than falling back to the namespace we just minted.
  return awaitNamespaceFile(path);
}

/**
 * Put `namespace` at `path` so that it is visible to other lanes only once it is COMPLETE, and so
 * that only one lane can ever succeed. True when this lane is the one that published it.
 *
 * `writeFileSync(..., { flag: 'wx' })` gets the second half right and the first half wrong: it
 * creates the file and only THEN writes into it, so for a moment the file exists and is EMPTY.
 * A loser reading inside that window saw no namespace and minted its own — the same split-
 * namespace outcome the `wx` flag was added to prevent, just through a narrower window (observed
 * 2026-09-17: six distinct namespaces against one recorded file, under full-suite load).
 * Writing the contents to a temp file first and then `link`ing it into place closes it: the link
 * is atomic, it fails with EEXIST when somebody else already published, and the name never exists
 * holding anything but the finished namespace.
 */
function publishNamespace(path: string, namespace: string): boolean {
  const staging = `${path}.${process.pid}.${randomBytes(4).toString('hex')}`;
  try {
    writeFileSync(staging, `${namespace}\n`, { flag: 'wx' });
    linkSync(staging, path);
    return true;
  } catch {
    return false;
  } finally {
    try {
      unlinkSync(staging);
    } catch {
      // never created, or already gone — the link (if any) keeps the contents alive regardless
    }
  }
}

/** How long a lane that lost the publish race waits for the winner's contents to appear. Orders
 * of magnitude more than the write it is waiting on, because being slow here is harmless and
 * guessing a namespace is not. */
const NAMESPACE_WAIT_MS = 2_000;
const NAMESPACE_POLL_MS = 5;

/** The namespace another lane published at `path`, waiting briefly for it to become readable.
 * Throws rather than returning a namespace this process minted itself: two lanes on different
 * namespaces is the failure this whole file exists to prevent, and it is silent, whereas this is
 * loud and names the file to delete. */
function awaitNamespaceFile(path: string): string {
  const deadline = Date.now() + NAMESPACE_WAIT_MS;
  for (;;) {
    const existing = readNamespaceFile(path);
    if (existing !== undefined) return existing;
    if (Date.now() >= deadline) break;
    sleepSync(NAMESPACE_POLL_MS);
  }
  throw new Error(
    `${path} exists but holds no namespace after ${NAMESPACE_WAIT_MS}ms. Another process created ` +
      'it and never finished writing it; delete the file and run again.',
  );
}

/** Block this thread for `ms`. Everything around it is synchronous, and the wait is a few
 * milliseconds of somebody else's `write` returning. */
function sleepSync(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

/** The namespace recorded at `path`, or undefined when there is no usable one there yet. */
function readNamespaceFile(path: string): string | undefined {
  if (!existsSync(path)) return undefined;
  try {
    const existing = readFileSync(path, 'utf8').trim();
    return existing === '' ? undefined : existing;
  } catch {
    return undefined;
  }
}

/** The port this project's daemon last answered on, or null when no `.guide/port` is recorded
 * yet (first run for this project). */
export function readRecordedPort(root: string): null | number {
  const path = portPath(root);
  if (!existsSync(path)) return null;
  const parsed = Number(readFileSync(path, 'utf8').trim());
  return Number.isInteger(parsed) && parsed > 0 ? parsed : null;
}

/** Persist the port this project's daemon now answers on, overwriting whatever was recorded
 * before (the namespace file is untouched — only the port moves). */
export function writeRecordedPort(root: string, port: number): void {
  writeFileSync(portPath(root), `${port}\n`);
}
