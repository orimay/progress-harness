import { RecordId, type Surreal } from 'surrealdb';
import type { BoardGuidanceEntry } from '../shared/protocol.ts';
import { findMessageByShortId } from '../tracker/db/messages.ts';
import { type MessageRecord, shortId } from '../tracker/db/schema.ts';
import { tagAliases } from '../tracker/db/tags.ts';
import {
  addTopicEntry,
  editTopicEntry,
  isScopeTag,
  listAllTopicEntries,
  listTopicEntries,
  listTopicTags,
  normalizeTopicTag,
  pickRuleTag,
  regenerateGuidance,
  ruleLineProblem,
  ruleTextProblem,
} from '../tracker/db/topics.ts';

/**
 * THE GUIDANCE TAB'S READ, EDIT, RENAME AND REMOVE, against the tracker's topic index. Kept out of
 * `index.ts` (which imports `vscode`) so a test can run them against the real `topic` page. Adding
 * and regenerating go through triage instead (`captureGuidance`): an agent splits the user's words
 * into entries — except a rule the user files under a tag themselves (`addGuidanceRule`).
 */
export function removeGuidancePayload(entryId: string): string {
  return JSON.stringify({ page: 'topic', topicId: entryId, clear: true, confirm: true });
}

/** Every entry in the index, as the Guidance tab paints them, each with the words it came from. */
export async function readGuidanceEntries(db: Surreal): Promise<BoardGuidanceEntry[]> {
  const entries = await listAllTopicEntries(db);
  const ids = [...new Map(entries.flatMap(e => (e.source ? [[String(e.source), e.source] as const] : []))).values()];
  const [messages] = ids.length
    ? await db.query<[MessageRecord[]]>('SELECT id, text FROM message WHERE id IN $ids', { ids })
    : [[] as MessageRecord[]];
  const words = new Map((messages ?? []).map(m => [String(m.id), m.text]));
  return entries.map(e => {
    const text = e.source && words.get(String(e.source));
    return {
      id: shortId(e.id),
      tags: e.tags,
      text: e.text,
      ...(e.rule ? { rule: e.rule } : {}),
      ...(e.source && text !== undefined ? { source: { id: shortId(e.source), text } } : {}),
    };
  });
}

/** Edit ONE entry directly. Throws the tracker's refusal, which the tab shows inline. */
export async function editGuidance(
  db: Surreal,
  entryId: string,
  tags: string[],
  text: string,
  rule: string,
): Promise<void> {
  const result = await editTopicEntry(db, new RecordId('topic', entryId.replace(/^topic:⟨?|⟩$/g, '')), { tags, text, rule });
  if ('refused' in result) throw new Error(`Not saved: ${result.refused}`);
}

/** Remove every entry from guidance message `messageId` and queue the adjusted words as guidance. */
export async function regenerateGuidanceFrom(db: Surreal, messageId: string, text: string): Promise<void> {
  if (text.trim() === '') throw new Error('Not regenerated: the guidance is empty.');
  const message = await findMessageByShortId(db, messageId);
  if (!message) throw new Error(`Not regenerated: no message ${messageId} in this tracker.`);
  await regenerateGuidance(db, message.id, text.trim());
}

/** Move every entry under tag `from` to `to`. `to` is held to `pickRuleTag` as if `from` were gone,
 *  so renaming to an existing tag merges into it. Scope tags are code's, never renamed. */
export async function renameGuidanceTag(db: Surreal, from: string, to: string): Promise<void> {
  const old = normalizeTopicTag(from);
  if (isScopeTag(old)) throw new Error(`Not renamed: "${old}" is built in.`);
  const entries = (await listTopicEntries(db, old)).filter(e => e.tags.includes(old));
  if (entries.length === 0) throw new Error(`Not renamed: no rule is filed under "${old}".`);
  const known = (await listTopicTags(db)).map(t => t.tag).filter(t => t !== old);
  const picked = pickRuleTag(to, known, await tagAliases(db));
  if ('refused' in picked) throw new Error(`Not renamed: ${picked.refused}`);
  if (picked.tag === old) return;
  for (const e of entries)
    await db.query('UPDATE $id SET tags = fn::tag_refs($tags)', {
      id: e.id,
      tags: [...new Set(e.tags.map(t => (t === old ? picked.tag : t)))],
    });
}

/** File the user's own rule under `tag`, no triage. Throws the tracker's refusal of the text. */
export async function addGuidanceRule(db: Surreal, tag: string, text: string, rule: string): Promise<void> {
  const problem = ruleTextProblem(text) ?? ruleLineProblem(rule);
  if (problem) throw new Error(`Not added: ${problem}`);
  const picked = pickRuleTag(tag, (await listTopicTags(db)).map(t => t.tag), await tagAliases(db));
  if ('refused' in picked) throw new Error(`Not added: ${picked.refused}`);
  await addTopicEntry(db, { tags: [picked.tag], text: text.trim(), rule });
}
