import { RecordId, type Surreal } from 'surrealdb';
import { cosineSimilarity, embedBatch } from '../embed.ts';
import { newTopicId, type TopicRecord } from './schema.ts';

/**
 * `topic` table write/read helpers — the per-tag index of reusable context (see `TopicRecord` for
 * why it is its own table and not the task-owned `context` one).
 *
 * Every read here is ordered `created_at ASC, id ASC` for the same reason `db/context.ts` pins its
 * own ordering: a bare `SELECT` returns rows in no defined order, and `created_at` alone resolves
 * to milliseconds, so two entries written inside one millisecond have nothing left to sort by.
 * Entries are read back in authoring order, which is the order a reader is told the rules in.
 */
const TOPICS_OLDEST_FIRST = 'created_at ASC, id ASC';

/** The key as it is stored: trimmed, never re-cased — see `TopicRecord.tag`. */
export function normalizeTopicTag(tag: string): string {
  return tag.trim();
}

/**
 * APPEND one entry under `tag`. Never an overwrite: a tag holds as many entries as have been
 * authored under it, and the caller that wants one gone names it and removes it.
 *
 * Returns the EXISTING row instead of writing a second one when the same tag already carries
 * byte-identical text — re-running an authoring call (a retry, a resumed worker replaying its own
 * log) must not double the rule in every brief that reads the tag.
 */
export async function addTopicEntry(
  db: Surreal,
  fields: { tag: string; text: string },
): Promise<{ entry: TopicRecord; created: boolean }> {
  const tag = normalizeTopicTag(fields.tag);
  const existing = await listTopicEntries(db, tag);
  const duplicate = existing.find(e => e.text === fields.text);
  if (duplicate) return { entry: duplicate, created: false };

  const id = new RecordId('topic', newTopicId());
  const [rows] = await db.query<[TopicRecord[]]>('CREATE $id SET tag = $tag, text = $text', {
    id,
    tag,
    text: fields.text,
  });
  const created = rows?.[0];
  if (!created) throw new Error('addTopicEntry: CREATE returned no row');
  return { entry: created, created: true };
}

/** Every entry filed under one tag, in authoring order. Empty for a tag nothing was filed under. */
export async function listTopicEntries(db: Surreal, tag: string): Promise<TopicRecord[]> {
  const [rows] = await db.query<[TopicRecord[]]>(
    `SELECT * FROM topic WHERE tag = $tag ORDER BY ${TOPICS_OLDEST_FIRST}`,
    { tag: normalizeTopicTag(tag) },
  );
  return rows ?? [];
}

/** Every entry in the index, in authoring order — the whole table, grouped by the caller. */
export async function listAllTopicEntries(db: Surreal): Promise<TopicRecord[]> {
  const [rows] = await db.query<[TopicRecord[]]>(
    `SELECT * FROM topic ORDER BY ${TOPICS_OLDEST_FIRST}`,
  );
  return rows ?? [];
}

/**
 * THE INDEX ITSELF: every tag that has context, with how many entries it carries, tag order.
 * This is the list a reader scans to decide which topics are relevant to what it is doing — the
 * skill-description move the user asked for — so it is sorted by TAG, not by write time.
 */
export async function listTopicTags(db: Surreal): Promise<{ tag: string; entries: number }[]> {
  const [rows] = await db.query<[{ tag: string; entries: number }[]]>(
    'SELECT tag, count() AS entries FROM topic GROUP BY tag ORDER BY tag ASC',
  );
  return rows ?? [];
}

/** Resolves an entry's short id (`t` + 6 base36 chars, minted by `newTopicId`) to its row. */
export async function findTopicEntryById(
  db: Surreal,
  id: string,
): Promise<TopicRecord | undefined> {
  const bare = id.replace(/^topic:/, '');
  const [rows] = await db.query<[TopicRecord[]]>('SELECT * FROM $id', {
    id: new RecordId('topic', bare),
  });
  return rows?.[0];
}

/** Remove ONE entry. The correction path: without it a mistyped rule would be taught forever to
 * every task carrying its tag. Nothing cascades — other entries under the tag are untouched. */
export async function deleteTopicEntry(db: Surreal, id: RecordId<'topic'>): Promise<void> {
  await db.query('DELETE $id', { id });
}

/**
 * ONE ROW of the candidate list a worker judges the index by — the tag, how much it carries, and
 * the one line that stands in for its content, which is the "description" half of the user's own
 * framing: "like when LLM decides if it needs skills, based on their description".
 */
export interface TopicCandidate {
  tag: string;
  entries: number;
  /** First line of the tag's first entry, clamped — what the tag is about, in one line. */
  description: string;
  /** 0..1, higher is closer. A HINT for ordering, never a decision — see `rankTopicsFor`. */
  relevance: number;
  /** The task already carries this tag, so it is shown as settled rather than offered again. */
  carried: boolean;
}

/** How much of a tag's context is fed to the embedder — a tag with fifty entries would otherwise
 *  drown its own subject in detail, and the model truncates anyway. */
const TOPIC_SUBJECT_CHARS = 1000;

/** Description clamp. Long enough for a full rule, short enough that ten candidates fit a screen. */
const TOPIC_DESCRIPTION_CHARS = 100;

/** Lowercased alphanumeric runs. `focus-assistant/ui` → focus, assistant, ui; the slug separators
 *  a tag is built from (`-`, `/`, `_`) are exactly what has to be split on for its subject words
 *  to be comparable with a task's prose. */
function wordsOf(text: string): string[] {
  return text.toLowerCase().match(/[a-z0-9]+/g) ?? [];
}

/**
 * How much of the TAG's own subject appears in the task's text, 0..1.
 *
 * Only the tag's words, never its entries': the tag is the subject, the entries are what is said
 * about it, and a long entry that happens to share a word with the task is not evidence the task
 * is about that subject. A tag whose every word is in the task scores 1.
 */
function tagWordHitRate(tag: string, taskWords: Set<string>): number {
  const words = [...new Set(wordsOf(tag))];
  if (words.length === 0) return 0;
  return words.filter(w => taskWords.has(w)).length / words.length;
}

/**
 * RANK the index against one task's text: every tag that carries context, closest first.
 *
 * It ranks and describes; it never decides. The user asked for the skill-description move — a
 * reader looks at what each subject is about and judges — so nothing here applies a tag, and no
 * candidate is hidden behind a threshold: a number that silently dropped the one relevant topic
 * would be worse than a list the reader has to read.
 *
 * TWO SIGNALS, whichever is stronger:
 *   · cosine between the task's embedding text and the tag's subject (tag + its entries), the
 *     same similarity `searchTasks` ranks by;
 *   · the share of the TAG's own words present in the task's text.
 * The lexical half is not a test affordance. The real embedder is registered only by
 * `cli-main.ts` and the extension's `activate` (see `embed-model.ts`), so anything else — a VSIX
 * install without the model, this suite — embeds to the zero vector, where every cosine is NaN
 * and a cosine-only ranking returns the table in an arbitrary order. Taking the MAX also means an
 * exact subject-word match ranks high even when the embedding disagrees, which is the case a
 * reader most wants to see.
 *
 * `options.semantic: false` skips embedding entirely — for the callers that only print a pointer
 * at the index (`start`, `show`), where loading a 345MB model to order three names is not a trade
 * worth making.
 */
export async function rankTopicsFor(
  db: Surreal,
  taskText: string,
  carriedTags: readonly string[],
  options: { semantic?: boolean } = {},
): Promise<TopicCandidate[]> {
  const all = await listAllTopicEntries(db);
  if (all.length === 0) return [];

  const byTag = new Map<string, TopicRecord[]>();
  for (const entry of all) {
    const existing = byTag.get(entry.tag);
    if (existing) existing.push(entry);
    else byTag.set(entry.tag, [entry]);
  }

  const tags = [...byTag.keys()];
  const vectors =
    options.semantic === false
      ? undefined
      : await embedBatch([
          taskText,
          ...tags.map(tag => topicSubjectText(tag, byTag.get(tag) ?? [])),
        ]);
  const taskWords = new Set(wordsOf(taskText));
  const carried = new Set(carriedTags);

  return tags
    .map((tag, i) => {
      const entries = byTag.get(tag) ?? [];
      const cosine = vectors ? cosineSimilarity(vectors[0], vectors[i + 1]) : Number.NaN;
      return {
        tag,
        entries: entries.length,
        description: describeTopic(entries),
        relevance: Math.max(
          Number.isFinite(cosine) ? cosine : 0,
          tagWordHitRate(tag, taskWords),
        ),
        carried: carried.has(tag),
      };
    })
    .sort((a, b) => b.relevance - a.relevance || a.tag.localeCompare(b.tag));
}

/** What the embedder is shown for one tag: its subject, then what has been said about it. */
function topicSubjectText(tag: string, entries: readonly TopicRecord[]): string {
  return `${tag}\n${entries.map(e => e.text).join('\n')}`.slice(0, TOPIC_SUBJECT_CHARS);
}

/** The first line of the first entry, clamped — a tag with no entries cannot reach here. */
function describeTopic(entries: readonly TopicRecord[]): string {
  const first = entries[0]?.text.split('\n')[0] ?? '';
  return first.length > TOPIC_DESCRIPTION_CHARS
    ? `${first.slice(0, TOPIC_DESCRIPTION_CHARS)}…`
    : first;
}

/**
 * THE READ THE INJECTION IS BUILT FROM: everything filed under the tags a task carries, grouped,
 * in the ORDER THE TAGS WERE GIVEN — a task's own tag order, which is the order a reader judged
 * the subjects in and therefore the order the rules should be read in.
 *
 * Tags with nothing filed under them are DROPPED rather than returned empty. A task's `tags` hold
 * whatever `retag`/`capture`/`triage` wrote as well as the ones set from the index, so most of
 * them name no context at all, and a caller printing a brief must only print what the index
 * actually holds.
 *
 * One query, not one per tag: the caller runs on `start`, the hottest page in the tracker.
 */
export async function listTopicEntriesForTags(
  db: Surreal,
  tags: readonly string[],
): Promise<{ tag: string; entries: TopicRecord[] }[]> {
  const wanted = [...new Set(tags.map(normalizeTopicTag))].filter(tag => tag !== '');
  if (wanted.length === 0) return [];
  const [rows] = await db.query<[TopicRecord[]]>(
    `SELECT * FROM topic WHERE tag IN $tags ORDER BY ${TOPICS_OLDEST_FIRST}`,
    { tags: wanted },
  );
  const byTag = new Map<string, TopicRecord[]>();
  for (const row of rows ?? []) {
    const existing = byTag.get(row.tag);
    if (existing) existing.push(row);
    else byTag.set(row.tag, [row]);
  }
  return wanted.flatMap(tag => {
    const entries = byTag.get(tag);
    return entries ? [{ tag, entries }] : [];
  });
}

/**
 * ONE index entry proposed as the ANSWER to a question a worker was about to park, and the tag it
 * was filed under — the shape the `question` page settles from.
 */
export interface TopicAnswer {
  tag: string;
  entry: TopicRecord;
  /** 0..1, the same two-signal score `rankTopicsFor` orders candidates by, measured against the
   *  ASK rather than the task. Above `TOPIC_ANSWER_BAR` or this row does not exist. */
  relevance: number;
}

/**
 * How close a carried topic has to sit to the ASK before the tracker answers FROM it without being
 * told to. Deliberately high: below the bar the question is not auto-answered, it is handed to the
 * worker with the carried entries printed beside it (`question`'s interposed branch), which costs
 * one call and still never reaches the user — so the bar only decides how often the cheap path is
 * taken, never whether a wrong rule is applied silently.
 *
 * Read against BOTH signals of `rankTopicsFor` (cosine, tag-word hit rate), whichever is stronger,
 * for the reason stated there: the real embedder is registered by `cli-main.ts` and the extension
 * host alone, so in a VSIX install — and in every test — the cosine half is NaN and the lexical
 * half is the only thing carrying the decision. 0.6 is "most of the tag's own subject words are in
 * the question", which for `focus-assistant/ui` means the ask has to name at least two of focus,
 * assistant, ui.
 */
const TOPIC_ANSWER_BAR = 0.6;

/**
 * DOES THE INDEX ALREADY ANSWER THIS? The closest entry filed under a tag the task CARRIES, if it
 * clears `TOPIC_ANSWER_BAR` against the question's own words.
 *
 * Only carried tags, never the whole index: a tag nobody judged to apply to this task has not been
 * accepted as governing it, and answering a worker out of an unvetted subject is how the index
 * would start inventing rules. The judging step is `{"page":"topic","task":"<id>"}`, and it stays
 * the gate.
 *
 * Scored against the ASK, not the task: a task can carry three subjects while the question in
 * front of the worker is about exactly one of them, and settling from whichever entry the TASK
 * ranks closest would answer a UI question out of a prose rule.
 *
 * Returns nothing rather than a best-effort row when nothing clears the bar — the caller's other
 * branch prints the carried entries in full and lets the worker judge, which is a better answer
 * than a weak match dressed as a decision.
 */
export async function findTopicAnswer(
  db: Surreal,
  tags: readonly string[],
  askText: string,
  options: { semantic?: boolean } = {},
): Promise<TopicAnswer | undefined> {
  const carried = await listTopicEntriesForTags(db, tags);
  if (carried.length === 0) return undefined;

  const flat = carried.flatMap(({ tag, entries }) => entries.map(entry => ({ entry, tag })));
  const vectors =
    options.semantic === false
      ? undefined
      : await embedBatch([askText, ...flat.map(({ entry, tag }) => topicSubjectText(tag, [entry]))]);
  const askWords = new Set(wordsOf(askText));

  const best = flat
    .map(({ entry, tag }, i) => {
      const cosine = vectors ? cosineSimilarity(vectors[0], vectors[i + 1]) : Number.NaN;
      return {
        entry,
        relevance: Math.max(
          Number.isFinite(cosine) ? cosine : 0,
          tagWordHitRate(tag, askWords),
        ),
        tag,
      };
    })
    // Strict `>`: authoring order breaks a tie, the same order every other read here returns.
    .reduce<TopicAnswer | undefined>(
      (found, row) => (found && found.relevance >= row.relevance ? found : row),
      undefined,
    );
  return best && best.relevance >= TOPIC_ANSWER_BAR ? best : undefined;
}
