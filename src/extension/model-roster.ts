/**
 * THE MODELS EACH CLI OFFERS, as last read from it.
 *
 * Nothing is ever invented: a CLI that cannot be read shows an empty roster that says so
 * (`source: 'fallback'`), or the last list it gave. That last list is kept across restarts, shown at
 * once on startup and refreshed right away; a live read is reused for a minute.
 */
import type { ModelChoice } from '../shared/protocol.ts';
import { type AgentBackend, BACKENDS, backendOf, findBin } from './backends/index.ts';
import { liftGoneHolds } from './session-limit.ts';

/** Where the roster is kept between sessions (VS Code's `globalState` in the host). */
export interface RosterStore {
  get<T>(key: string): T | undefined;
  update(key: string, value: unknown): Thenable<void> | Promise<void>;
}

const MODEL_CACHE_MS = 60_000;
/** Where the last roster of every CLI is kept between sessions. */
const ROSTER_KEY = 'progressHarness.modelRoster';
type Discovered = Pick<ModelChoice, 'models' | 'source' | 'sourceNote'>;
let modelCache: null | { at: number; byBackend: Record<string, Discovered> } = null;
let modelPromise: null | Promise<void> = null;
let rosterStore: undefined | RosterStore;

/** Show the rosters the CLIs gave last session right away, stale so they are refreshed at once. */
export function restoreModelCache(store: RosterStore): void {
  rosterStore = store;
  const saved = store.get<Record<string, Discovered>>(ROSTER_KEY);
  if (!saved || typeof saved !== 'object') return;
  const byBackend: Record<string, Discovered> = {};
  for (const b of BACKENDS) {
    const d = saved[b.id];
    if (!Array.isArray(d?.models) || !d.models.length) continue;
    byBackend[b.id] = {
      source: d.source,
      models: d.models,
      sourceNote: `Last list ${b.label} CLI gave — checking it again now.`,
    };
  }
  modelCache = { at: 0, byBackend };
}

/** Drop the model roster cache (after a binary changes, so discovery re-probes). */
export function invalidateModelCache(): void {
  if (modelCache) modelCache.at = 0;
}

/** A CLI that could not be read: no models, and the last list it gave if there was one. */
function unreachable(b: AgentBackend, last: Discovered | undefined): Discovered {
  return last?.models.length
    ? {
        source: 'fallback',
        models: last.models,
        sourceNote: `${b.label} CLI not reachable — showing the last list it gave.`,
      }
    : {
        source: 'fallback',
        models: [],
        sourceNote: `${b.label} CLI not reachable — no models to show until it answers.`,
      };
}

/** Non-blocking read: the cached roster right now, empty before any CLI has answered. */
export function modelsFor(backend: string): Discovered {
  return (
    modelCache?.byBackend[backend] ?? {
      source: 'fallback',
      models: [],
      sourceNote: `Reading the ${backendOf(backend).label} CLI for its models…`,
    }
  );
}

/** True while no roster is known at all — the pickers show a disabled placeholder instead of an
 *  empty list. A roster kept from last session ends this at once and keeps serving the pickers
 *  through the refresh. */
export function modelsLoading(): boolean {
  return modelCache === null;
}

/** The moment the cached roster went stale, when a fresh discovery should run. */
function cacheStale(): boolean {
  return !modelCache || Date.now() - modelCache.at > MODEL_CACHE_MS;
}

/** Run (or join) one shared background discovery; resolves when the roster is settled. */
export function ensureModelsDiscovery(): Promise<void> {
  if (!cacheStale()) return Promise.resolve();
  if (!modelPromise)
    modelPromise = discoverAll().finally(() => {
      modelPromise = null;
    });
  return modelPromise;
}

/** Probe every backend in parallel, record the settled roster and keep it for the next session. */
async function discoverAll(): Promise<void> {
  const last = modelCache?.byBackend ?? {};
  const settled = await Promise.all(
    BACKENDS.map(async (b): Promise<[string, Discovered]> => {
      const bin = findBin(b);
      const roster = bin ? await b.discoverModels(bin).catch(() => undefined) : undefined;
      return [
        b.id,
        roster?.models.length
          ? { source: 'cli', models: roster.models, sourceNote: roster.note }
          : unreachable(b, last[b.id]),
      ];
    }),
  );
  modelCache = { at: Date.now(), byBackend: Object.fromEntries(settled) };
  // A model held as `gone` that the CLI lists again is back: only a live listing proves it.
  liftGoneHolds(settled.flatMap(([, d]) => (d.source === 'cli' ? d.models.map(m => m.id) : [])));
  void rosterStore?.update(ROSTER_KEY, modelCache.byBackend);
}
