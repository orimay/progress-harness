import { RecordId, type Surreal } from 'surrealdb';
import type { BoardGuidanceEntry } from '../shared/protocol.ts';
import { findMessageByShortId } from '../tracker/db/messages.ts';
import { type MessageRecord, shortId } from '../tracker/db/schema.ts';
import { editTopicEntry, listAllTopicEntries, regenerateGuidance } from '../tracker/db/topics.ts';

/**
 * THE GUIDANCE TAB'S READ, EDIT AND REMOVE, against the tracker's topic index. Kept out of
 * `index.ts` (which imports `vscode`) so a test can run them against the real `topic` page. Adding
 * and regenerating go through triage instead (`captureGuidance`): an agent splits the user's words
 * into entries.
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
      ...(e.source && text !== undefined ? { source: { id: shortId(e.source), text } } : {}),
    };
  });
}

/** Edit ONE entry directly. Throws the tracker's refusal, which the tab shows inline. */
export async function editGuidance(db: Surreal, entryId: string, tags: string[], text: string): Promise<void> {
  const result = await editTopicEntry(db, new RecordId('topic', entryId.replace(/^topic:/, '')), { tags, text });
  if ('refused' in result) throw new Error(`Not saved: ${result.refused}`);
}

/** Remove every entry from guidance message `messageId` and queue the adjusted words as guidance. */
export async function regenerateGuidanceFrom(db: Surreal, messageId: string, text: string): Promise<void> {
  if (text.trim() === '') throw new Error('Not regenerated: the guidance is empty.');
  const message = await findMessageByShortId(db, messageId);
  if (!message) throw new Error(`Not regenerated: no message ${messageId} in this tracker.`);
  await regenerateGuidance(db, message.id, text.trim());
}
