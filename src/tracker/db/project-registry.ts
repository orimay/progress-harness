import { randomBytes } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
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
  try {
    // `wx`, so exactly ONE of N cold processes on a brand-new project creates the namespace and
    // the rest read what it created. A plain write here was a check-then-write race, and it was
    // the root cause of the cold-start storm (task 39c1zxd3h54san633zuw): ten simultaneous first
    // runs each generated their OWN random namespace and each overwrote the file, so the lane that
    // spawned the daemon served namespace X while every other lane looked for namespace Y, found
    // "somebody else's daemon" on the port, refused to adopt it — correctly — and spawned a second
    // writer on the one surrealkv store. It also splits the project's own data across namespaces
    // in that store, which is how a tracker reads back empty.
    writeFileSync(path, `${namespace}\n`, { flag: 'wx' });
    return namespace;
  } catch {
    // Somebody created it between our read and our write: theirs wins, always — it is the one the
    // daemon may already be serving.
    return readNamespaceFile(path) ?? namespace;
  }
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
