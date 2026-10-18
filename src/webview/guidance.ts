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
  { tag: 'all-work', label: 'Everywhere', hint: 'In the brief of every agent, on every task.' },
  {
    tag: 'question',
    label: 'On questions',
    hint: 'Read when an agent is about to ask you something. If the rule answers it, the agent goes on without asking.',
  },
  {
    tag: 'lane/task',
    label: 'Task workers',
    hint: 'In the brief every task worker reads when it picks up a task, kept for the whole task.',
  },
  { tag: 'lane/triage', label: 'Triage', hint: 'In the brief of every agent that turns your messages into tasks.' },
  { tag: 'lane/validate', label: 'Validators', hint: 'In the brief of every agent that checks a finished task.' },
  {
    tag: 'moment/start',
    label: 'At task start',
    hint: 'A step before work begins: the task worker must do it and confirm, e.g. “commit leftover work”.',
  },
  {
    tag: 'moment/progress',
    label: 'At each progress log',
    hint: 'A check each time the task worker logs progress: it confirms before going on.',
  },
  {
    tag: 'moment/end',
    label: 'At task end',
    hint: 'A step before a task may finish: the worker cannot complete until it confirms, e.g. “commit all work”.',
  },
] as const;

const SCOPE_TAGS: readonly string[] = GUIDANCE_SCOPES.map(s => s.tag);

/** The add form's choice that leaves where a rule applies to the agent filing it — not a tag: it
 *  is sent as `agentPlaces`, and the agent is shown how every placement works. */
export const AGENT_PLACES = {
  value: 'agent-places',
  label: 'Let the agent decide',
  hint: 'The agent filing it is told how and where rules apply, and picks the place for each rule itself.',
} as const;

const EXCLUSIVE: readonly string[] = ['all-work', AGENT_PLACES.value];

/** `now`, the scope picked after one click, kept from holding "Everywhere" or "Let the agent
 *  decide" beside any other choice: the one just checked wins over the rest. */
export function exclusiveScope(now: string[], before: readonly string[]): string[] {
  if (now.length === 1 || !now.some(tag => EXCLUSIVE.includes(tag))) return now;
  const added = now.find(tag => !before.includes(tag));
  return added !== undefined && EXCLUSIVE.includes(added) ? [added] : now.filter(tag => !EXCLUSIVE.includes(tag));
}

/** A rule's stored text: its title, and the rule below it when there is one. */
export function ruleText(title: string, rule: string): string {
  return rule.trim() === '' ? title.trim() : `${title.trim()}\n${rule.trim()}`;
}

/** A tag that is not a scope names a TOPIC: the filter for entries reached by topic alone. */
export const SUBJECT_SCOPE = {
  label: 'Topics only',
  hint: 'Told only to workers whose task carries one of the rule’s topics.',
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

/** When agents are told a group's rules, in one sentence — the line under its heading. */
export function groupHint(tag: string): string {
  return (
    GUIDANCE_SCOPES.find(s => s.tag === tag)?.hint ?? `Told to workers whose task carries the topic “${tag}”.`
  );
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
