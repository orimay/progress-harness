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

/**
 * WHERE AN ENTRY APPLIES — the scope tags the tracker reads beside subject tags (`isScopeTag` in
 * src/tracker/db/topics.ts): a moment (`all-work`, `question`, `moment/*`) or a lane (`lane/*`). An entry with
 * none reaches the tasks carrying its subject tags.
 */
export const GUIDANCE_SCOPES = [
  { tag: 'all-work', label: 'Everywhere', hint: 'Every worker is briefed with it, on every task.' },
  {
    tag: 'question',
    label: 'On questions',
    hint: 'Read first when an agent raises a question, and can answer it without you.',
  },
  { tag: 'lane/task', label: 'Task workers', hint: 'Only workers doing tasks are briefed with it.' },
  { tag: 'lane/triage', label: 'Triage', hint: 'Only workers triaging your messages are briefed with it.' },
  { tag: 'lane/validate', label: 'Validators', hint: 'Only workers checking finished tasks are briefed with it.' },
  { tag: 'moment/start', label: 'At task start', hint: 'Shown to a task worker when it starts a task.' },
  { tag: 'moment/progress', label: 'At each progress log', hint: 'Shown to a task worker each time it logs progress.' },
  {
    tag: 'moment/end',
    label: 'At task end',
    hint: 'Shown to a task worker before it may complete a task, e.g. “commit all work”.',
  },
] as const;

const SCOPE_TAGS: readonly string[] = GUIDANCE_SCOPES.map(s => s.tag);

/** `now`, the scope picked after one click, kept from holding "Everywhere" beside any other scope:
 *  the scope just checked wins over the rest. */
export function exclusiveScope(now: string[], before: readonly string[]): string[] {
  if (!now.includes('all-work') || now.length === 1) return now;
  return before.includes('all-work') ? now.filter(tag => tag !== 'all-work') : ['all-work'];
}

/** A rule's stored text: its title, and the rule below it when there is one. */
export function ruleText(title: string, rule: string): string {
  return rule.trim() === '' ? title.trim() : `${title.trim()}\n${rule.trim()}`;
}

/** What an entry with no scope tag shows, and the filter for those entries. */
export const SUBJECT_SCOPE = {
  label: 'By subject',
  hint: 'Tasks carrying one of its tags are briefed with it.',
} as const;

/** The scope tags an entry carries, in `GUIDANCE_SCOPES` order. */
export function entryScopes(entry: BoardGuidanceEntry): (typeof GUIDANCE_SCOPES)[number][] {
  return GUIDANCE_SCOPES.filter(s => entry.tags.includes(s.tag));
}

/** The tags that name a subject rather than a scope. */
export function subjectTags(tags: readonly string[]): string[] {
  return tags.filter(tag => !SCOPE_TAGS.includes(tag));
}

/** `all` = every entry; a scope tag = entries carrying it; `subject` = entries with no scope. */
export type GuidanceFilter = 'all' | 'subject' | (typeof GUIDANCE_SCOPES)[number]['tag'];

export function filterGuidance(entries: readonly BoardGuidanceEntry[], filter: GuidanceFilter): BoardGuidanceEntry[] {
  if (filter === 'all') return [...entries];
  if (filter === 'subject') return entries.filter(e => entryScopes(e).length === 0);
  return entries.filter(e => e.tags.includes(filter));
}

/** A scope tag's label, for a group headed by one. */
export function scopeLabel(tag: string): string | undefined {
  return GUIDANCE_SCOPES.find(s => s.tag === tag)?.label;
}

/** One tag of the index with its entries, oldest first. */
export interface GuidanceGroup {
  tag: string;
  entries: BoardGuidanceEntry[];
}

/** Entries grouped by tag: scope tags first in `GUIDANCE_SCOPES` order, then subject tags in
 *  alphabetical order — the order the tracker's own index prints. An entry with several tags is
 *  listed under each of them. */
export function groupGuidance(entries: readonly BoardGuidanceEntry[]): GuidanceGroup[] {
  const byTag = new Map<string, BoardGuidanceEntry[]>();
  for (const entry of entries)
    for (const tag of entry.tags) byTag.set(tag, [...(byTag.get(tag) ?? []), entry]);
  return [...byTag]
    .map(([tag, list]) => ({ tag, entries: list }))
    .sort((a, b) => scopeRank(a.tag) - scopeRank(b.tag) || a.tag.localeCompare(b.tag));
}

/** Each entry's HOME — the first group listing it, where it shows in full. Every later group lists
 *  it as one line pointing there, so a rule filed under three tags is not read three times. */
export function homeGroups(groups: readonly GuidanceGroup[]): Map<string, string> {
  const home = new Map<string, string>();
  for (const group of groups) for (const entry of group.entries) if (!home.has(entry.id)) home.set(entry.id, group.tag);
  return home;
}

/** Where a group's tag came from and what it does, in one sentence — the heading's explanation.
 *  Scope tags are built in; a subject tag was named by whoever filed its first rule. */
export function tagOrigin(group: GuidanceGroup): string {
  const scope = GUIDANCE_SCOPES.find(s => s.tag === group.tag);
  if (scope) return `Built-in scope “${group.tag}”: ${scope.hint}`;
  const n = group.entries.length;
  const fromYou = group.entries.filter(e => e.source).length;
  const origin =
    fromYou === n
      ? 'named by the agent that filed guidance you sent under it'
      : fromYou === 0
        ? 'its rules filed directly, by an agent on a task or by you here'
        : `${fromYou} of its ${n} rules filed by an agent from guidance you sent, the rest directly`;
  return `Tag “${group.tag}”, ${origin}. Tasks carrying it are briefed with its rules.`;
}

function scopeRank(tag: string): number {
  const at = SCOPE_TAGS.indexOf(tag);
  return at < 0 ? SCOPE_TAGS.length : at;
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
