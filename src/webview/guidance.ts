import { ref } from 'vue';
import type { BoardGuidanceEntry, HostMessage } from '../shared/protocol.ts';
import { sendTracked } from './bridge.ts';

/**
 * THE GUIDANCE INDEX, as the Guidance tab reads it: `loadGuidance` out, a `guidance` frame back.
 * The entries are the tracker's topic index — standing rules for agents, each filed under a tag.
 */
export type GuidanceStatus = 'failed' | 'idle' | 'loaded' | 'loading';

export const guidanceEntries = ref<BoardGuidanceEntry[]>([]);
export const guidanceStatus = ref<GuidanceStatus>('idle');
/** The host's own sentence, when `guidanceStatus` is `failed`. */
export const guidanceFailure = ref<null | string>(null);

/** A rule's stored text: its title, and the rule below it when there is one. */
export function ruleText(title: string, rule: string): string {
  return rule.trim() === '' ? title.trim() : `${title.trim()}\n${rule.trim()}`;
}

/** One tag of the index with its entries, oldest first. */
export interface GuidanceGroup {
  tag: string;
  entries: BoardGuidanceEntry[];
}

/** Entries grouped by tag, tags in alphabetical order — the order the tracker's own index prints.
 *  An entry with several tags is listed under each of them. */
export function groupGuidance(entries: readonly BoardGuidanceEntry[]): GuidanceGroup[] {
  const byTag = new Map<string, BoardGuidanceEntry[]>();
  for (const entry of entries)
    for (const tag of entry.tags) byTag.set(tag, [...(byTag.get(tag) ?? []), entry]);
  return [...byTag]
    .map(([tag, list]) => ({ tag, entries: list }))
    .sort((a, b) => a.tag.localeCompare(b.tag));
}

/** An entry's title: its first non-blank line. */
export function entryTitle(entry: BoardGuidanceEntry): string {
  return entry.text.split('\n').find(line => line.trim() !== '')?.trim() ?? '';
}

/** Everything under the title line — empty for a one-line entry. */
export function entryBody(entry: BoardGuidanceEntry): string {
  const lines = entry.text.split('\n');
  const titleAt = lines.findIndex(line => line.trim() !== '');
  return lines.slice(titleAt + 1).join('\n').trim();
}

/** The folder the entries held (or asked for) belong to. */
let heldRoot: null | string = null;

/** Ask for folder `root`'s index. Entries of another folder go at once; the folder's own stay until
 *  the answer replaces them. */
export function loadGuidance(root: null | string): void {
  if (root !== heldRoot) guidanceEntries.value = [];
  heldRoot = root;
  guidanceStatus.value = 'loading';
  guidanceFailure.value = null;
  void sendTracked({ type: 'loadGuidance' }).catch((err: unknown) => {
    guidanceStatus.value = 'failed';
    guidanceFailure.value = err instanceof Error ? err.message : String(err);
  });
}

/** Feed every host frame here. Only a `guidance` frame is taken. */
export function acceptGuidance(frame: HostMessage): boolean {
  if (frame.type !== 'guidance') return false;
  // An index read for a folder the board has since switched away from is not this folder's.
  if (frame.root !== heldRoot) return true;
  guidanceEntries.value = frame.entries;
  guidanceStatus.value = 'loaded';
  return true;
}

/** Test seam: back to a tab that has read nothing. */
export function resetGuidance(): void {
  guidanceEntries.value = [];
  guidanceStatus.value = 'idle';
  guidanceFailure.value = null;
  heldRoot = null;
}
