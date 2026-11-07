import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';

/** How many past durations each check key keeps. */
export const DURATION_HISTORY = 10;

interface Entry { version: string; durations: number[] }
type Store = Record<string, Entry>;

function load(file: string): Store {
  if (!existsSync(file)) return {};
  try { return JSON.parse(readFileSync(file, 'utf8')) as Store; } catch { return {}; }
}

/** Record one finished run of a check. A recipe version change drops the old history. */
export function recordDuration(file: string, key: string, version: string, ms: number): void {
  const store = load(file);
  const prev = store[key];
  const durations = prev && prev.version === version ? prev.durations : [];
  store[key] = { version, durations: [...durations, ms].slice(-DURATION_HISTORY) };
  mkdirSync(dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify(store));
  renameSync(tmp, file);
}

/** Median of the kept durations for this key at this recipe version; undefined when none. */
export function checkEta(file: string, key: string, version: string): number | undefined {
  const entry = load(file)[key];
  if (!entry || entry.version !== version || entry.durations.length === 0) return undefined;
  const s = [...entry.durations].sort((a, b) => a - b);
  const mid = s.length >> 1;
  return s.length % 2 ? s[mid] : (s[mid - 1] + s[mid]) / 2;
}
