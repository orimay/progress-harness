import { RecordId, type Surreal } from 'surrealdb';
import { cosineSimilarity, embedBatch } from '../embed.ts';
import { captureGuidance } from './messages.ts';
import { newTopicId, type MessageRecord, type TopicRecord } from './schema.ts';
import { tagAliases } from './tags.ts';

/**
 * `topic` table write/read helpers — the per-tag index of reusable context (see `TopicRecord` for
 * why it is its own table and not the task-owned `context` one).
 *
 * Every read here is ordered `created_at ASC, id ASC` for the same reason `db/context.ts` pins its
 * own ordering: a bare `SELECT` returns rows in no defined order, and `created_at` alone resolves
 * to milliseconds, so two entries written inside one millisecond have nothing left to sort by —
 * which is why `addTopicEntry` never lets two entries share one. Entries are read back in
 * authoring order, which is the order a reader is told the rules in.
 */
const TOPICS_OLDEST_FIRST = 'created_at ASC, id ASC';

/**
 * TRIGGER TAGS — tags that name a MOMENT instead of a subject. An entry filed under one is read
 * every time that moment comes, whether or not the task carries the tag: `question` entries are
 * consulted on every question a worker raises (`resolveQuestionFromTopics` in `step.ts`), and
 * `all-work` entries are briefed to every worker starting any task (`topicContextLines`) — a rule
 * such as "tests first for every feature and bug fix" filed under a subject tag like `test` would
 * reach only tasks about tests (`heczd4c1ch7s5a7hnla7`).
 *
 * Closed on purpose, and only code adds to it: no agent or curator may coin a trigger tag
 * (decided on task `keqagyxkc6fw9w5iappx`), because an entry under one reaches every task at once.
 */
export const TRIGGER_TAGS = ['question', 'all-work'] as const;
export type TriggerTag = (typeof TRIGGER_TAGS)[number];

function isTriggerTag(tag: string): tag is TriggerTag {
  return (TRIGGER_TAGS as readonly string[]).includes(tag);
}

/** The worker lanes guidance can be scoped to. */
export const GUIDANCE_LANES = ['task', 'triage', 'validate'] as const;
export type GuidanceLane = (typeof GUIDANCE_LANES)[number];

/**
 * LANE TAGS — `lane/<lane>`, the third kind of scope beside the two trigger tags. Unlike them a
 * lane tag RESTRICTS: an entry carrying one reaches only workers of that lane, through its subject
 * tags; with no subject tag it reaches every worker of that lane. An entry with no lane tag reaches
 * any lane, which is what every entry filed before lanes existed does. Closed like `TRIGGER_TAGS`.
 */
export const LANE_TAGS = GUIDANCE_LANES.map(lane => `lane/${lane}` as const);

export function laneTag(lane: GuidanceLane): string {
  return `lane/${lane}`;
}

/** The points in a task worker's run guidance can be scoped to. */
export const GUIDANCE_MOMENTS = ['start', 'progress', 'end'] as const;
export type GuidanceMoment = (typeof GUIDANCE_MOMENTS)[number];

/**
 * MOMENT TAGS — `moment/<moment>`, read on ONE page only: `start`, `progress`, or `complete` before
 * it is accepted (`end`). Like a lane tag it RESTRICTS: an entry carrying one is never in the
 * standing brief or a question's lookup, only at its moment. With no subject tag it reaches every
 * task at that moment; with subject tags, only tasks carrying one. Closed like `TRIGGER_TAGS`.
 */
export const MOMENT_TAGS = GUIDANCE_MOMENTS.map(moment => `moment/${moment}` as const);

export function momentTag(moment: GuidanceMoment): string {
  return `moment/${moment}`;
}

function isMomentTag(tag: string): boolean {
  return (MOMENT_TAGS as readonly string[]).includes(tag);
}

/** A tag that names a scope (a moment or a lane) rather than a subject. Only code names these. */
export function isScopeTag(tag: string): boolean {
  return isTriggerTag(tag) || (LANE_TAGS as readonly string[]).includes(tag) || isMomentTag(tag);
}

/** May an entry reach a worker of `lane`? No lane tag = any lane; no lane known = unscoped only. */
export function entryFitsLane(entry: { tags: readonly string[] }, lane?: GuidanceLane): boolean {
  const lanes = entry.tags.filter(tag => (LANE_TAGS as readonly string[]).includes(tag));
  return lanes.length === 0 || (lane !== undefined && lanes.includes(laneTag(lane)));
}

/** The tags a question is checked against: `question` first — guidance written for this moment is
 *  read before anything else — then the task's own, `all-work`, and the asking worker's lane. */
export function questionTopicTags(taskTags: readonly string[], lane?: GuidanceLane): string[] {
  return ['question', ...taskTags, 'all-work', ...(lane ? [laneTag(lane)] : [])];
}

/** The tags a worker's brief is read from: the task's own, then `all-work`, then its lane's. */
export function briefTopicTags(taskTags: readonly string[], lane?: GuidanceLane): string[] {
  return [...taskTags, 'all-work', ...(lane ? [laneTag(lane)] : [])];
}

/** The key as it is stored: trimmed, never re-cased — see `TopicRecord.tags`. */
export function normalizeTopicTag(tag: string): string {
  return tag.trim();
}

/** One subject, lowercase-hyphenated — the shape `{"help":"topic"}` asks a NEW tag to take. Flat:
 *  no `<area>/<subject>`, so `ui` is its own tag and a rule about the UI of one area carries both
 *  (`mobile-app`, `ui`) — user message up7ub4paip4c2bgs3akv. */
const TOPIC_TAG_SHAPE = /^[a-z0-9]+(-[a-z0-9]+)*$/;

/** Names that gather nothing (`misc`) or describe the index instead of a subject (`rule`). */
const VAGUE_TOPIC_TAGS = new Set([
  'misc',
  'other',
  'general',
  'important',
  'note',
  'rule',
  'topic',
  'decision',
  'workflow',
  'process',
]);

/** Kinds of task, not subjects: a rule for every bug fix or feature is a rule for all work. */
const TASK_KIND_TAGS = new Set(['bug', 'feature', 'fix', 'chore']);

/** A title line longer than this is a rule, not a title a reader can scan. */
export const TOPIC_TITLE_MAX_CHARS = 100;

/**
 * Which tag a standing rule is filed under: an EXISTING tag when `tag` names one (verbatim) or a
 * trigger tag (code coined it, so filing under it coins nothing), else a NEW tag only if it
 * follows the `{"help":"topic"}` rules and is not an alias of a tag (`tag.aliases`, edited on the
 * `tag-alias` page) — `ux` beside `ui` is the same subject split in two, and every task tagged
 * with one would miss the other's rules. `aliases` maps alias → tag (`tagAliases`).
 */
export function pickRuleTag(
  tag: string,
  existing: readonly string[],
  aliases: Readonly<Record<string, string>>,
): { tag: string; reused: boolean } | { refused: string; twin?: string; scopeWord?: true } {
  const wanted = normalizeTopicTag(tag);
  // `moment` + `start` filed two "before starting" rules as subjects no moment page reads
  // (at9608tsqu7dvy6c9eo9) — checked before reuse, so the stray tags cannot spread.
  if ((GUIDANCE_MOMENTS as readonly string[]).includes(wanted))
    return {
      refused: `"${wanted}" is a moment, not a subject — scope the rule "moment/${wanted}", one tag.`,
      scopeWord: true,
    };
  if (wanted === 'moment' || wanted === 'lane')
    return {
      refused: `"${wanted}" names a kind of scope, not a subject — send one of ${(wanted === 'moment' ? MOMENT_TAGS : LANE_TAGS).map(t => `"${t}"`).join(', ')}, one tag.`,
      scopeWord: true,
    };
  if (existing.includes(wanted) || isScopeTag(wanted)) return { tag: wanted, reused: true };
  if (wanted.startsWith('lane/'))
    return {
      refused: `"${wanted}" is not a lane — scope a rule to one of ${LANE_TAGS.map(t => `"${t}"`).join(', ')}.`,
    };
  if (wanted.startsWith('moment/'))
    return {
      refused: `"${wanted}" is not a moment — scope a rule to one of ${MOMENT_TAGS.map(t => `"${t}"`).join(', ')}.`,
    };
  if (!TOPIC_TAG_SHAPE.test(wanted))
    return {
      refused: `"${wanted}" is not a valid new tag — lowercase words joined by hyphens, one subject, no "/" (e.g. "test", "ui"). A rule about several subjects carries several tags.`,
    };
  if (VAGUE_TOPIC_TAGS.has(wanted.replace(/s$/, '')))
    return {
      refused: `"${wanted}" names no subject — a tag says what the rule is ABOUT ("test", "ui"), never "misc", "important", "rule" or "topic".`,
    };
  if (TASK_KIND_TAGS.has(wanted.replace(/s$/, '')))
    return {
      refused: `"${wanted}" names a kind of task, not a subject — a rule for every one goes under "all-work".`,
    };
  const twin = aliases[wanted];
  if (twin)
    return {
      refused: `"${wanted}" is the same subject as the existing tag "${twin}" — reuse it.`,
      twin,
    };
  return { tag: wanted, reused: false };
}

/** Why `text` cannot be filed as a rule entry, or `undefined` when it opens with a short title
 *  line. The rule below it is optional: a title can be the whole rule. */
export function ruleTextProblem(text: string): string | undefined {
  const lines = text.split('\n').filter(line => line.trim() !== '');
  const title = lines[0]?.trim() ?? '';
  if (title === '') return 'the rule text is empty.';
  if (title.length > TOPIC_TITLE_MAX_CHARS)
    return `the title line is ${title.length} characters — keep it to ${TOPIC_TITLE_MAX_CHARS} or fewer, and move the detail to the lines below it.`;
  return undefined;
}

/** Why `rule` cannot be an entry's rule line, or `undefined` when it is one non-empty line. The
 *  task brief prints it under the title, so it is stated by whoever files the entry — never guessed
 *  from the body, whose first sentence is often background (`We strive for…`). */
export function ruleLineProblem(rule: string | undefined): string | undefined {
  if (rule === undefined || rule.trim() === '')
    return 'no "rule" given — send "rule": "<one line: what to do>", the line every task brief prints under the title.';
  if (rule.trim().includes('\n')) return '"rule" is one line — move the detail into "text".';
  return undefined;
}

/** Trimmed, blanks dropped, each tag once, in the order given. */
export function normalizeTopicTags(tags: readonly string[]): string[] {
  return [...new Set(tags.map(normalizeTopicTag))].filter(tag => tag !== '');
}

/**
 * APPEND one entry under `tags`. Never an overwrite: a tag holds as many entries as have been
 * authored under it, and the caller that wants one gone names it and removes it.
 *
 * Returns the EXISTING row instead of writing a second one when an entry under any of the tags
 * already carries byte-identical text — re-running an authoring call (a retry, a resumed worker
 * replaying its own log) must not double the rule in every brief that reads the tag. A tag that
 * row does not carry yet is added to it: the same rule filed under a second subject is one entry
 * with two tags, never two copies that drift apart.
 */
export async function addTopicEntry(
  db: Surreal,
  fields: { tags: readonly string[]; text: string; rule?: string; source?: RecordId<'message'> },
): Promise<{ entry: TopicRecord; created: boolean }> {
  const tags = normalizeTopicTags(fields.tags);
  if (tags.length === 0) throw new Error('addTopicEntry: no tag given');
  const [same] = await db.query<[TopicRecord[]]>(
    `SELECT * FROM topic WHERE text = $text AND tags CONTAINSANY (SELECT VALUE id FROM tag WHERE name IN $tags) ORDER BY ${TOPICS_OLDEST_FIRST}`,
    { tags, text: fields.text },
  );
  const duplicate = same?.[0];
  if (duplicate) {
    const missing = tags.filter(tag => !duplicate.tags.includes(tag));
    // A refiling that states the rule line the old row lacks gives it one.
    const rule = duplicate.rule === undefined ? fields.rule?.trim() : undefined;
    if (missing.length === 0 && rule === undefined) return { entry: duplicate, created: false };
    const [rows] = await db.query<[TopicRecord[]]>(
      'UPDATE $id SET tags = array::union(tags, fn::tag_refs($missing)), rule = $rule ?? rule',
      { id: duplicate.id, missing, rule },
    );
    return { entry: rows?.[0] ?? duplicate, created: false };
  }

  // `created_at` is stamped at least 1ms after the newest entry: `created_at` resolves to
  // milliseconds and ids are random, so two entries filed inside one millisecond (one triage call
  // filing several rules) would otherwise read back in a coin-flip order, not authoring order.
  const id = new RecordId('topic', newTopicId());
  const [, rows] = await db.query<[null, TopicRecord[]]>(
    `LET $last = (SELECT VALUE created_at FROM topic ORDER BY created_at DESC LIMIT 1)[0];
     CREATE $id SET tags = fn::tag_refs($tags), text = $text, rule = $rule, source = $source,
       created_at = IF $last = NONE THEN time::now() ELSE array::max([time::now(), $last + 1ms]) END`,
    { id, tags, text: fields.text, rule: fields.rule?.trim(), source: fields.source },
  );
  const created = rows?.[0];
  if (!created) throw new Error('addTopicEntry: CREATE returned no row');
  return { entry: created, created: true };
}

/** Every line a reader of `entry` is told — its text lines, then its rule — trimmed, blanks dropped.
 *  The unit merge and split are held lossless by. */
export function topicLines(entry: { text: string; rule?: string }): string[] {
  return [...entry.text.split('\n'), entry.rule ?? ''].map(l => l.trim()).filter(l => l !== '');
}

/**
 * LOSSLESS MERGE: the rule being filed and the existing entries it overlaps become ONE entry. The
 * filer's text and rule lead; every old line or old rule the new text does not already say is
 * appended verbatim, and the tags are the union — so nothing either side said is lost (user,
 * msg id5v6t9w). The oldest old entry keeps its id, so handles already cited stay valid; the
 * others are removed.
 */
export async function mergeTopicEntries(
  db: Surreal,
  olds: readonly TopicRecord[],
  fields: { tags: readonly string[]; text: string; rule?: string; source?: RecordId<'message'> },
): Promise<TopicRecord> {
  const [oldest] = await db.query<[TopicRecord[]]>(
    `SELECT * FROM topic WHERE id IN $ids ORDER BY ${TOPICS_OLDEST_FIRST}`,
    { ids: olds.map(old => old.id) },
  );
  const [keep, ...rest] = oldest ?? [];
  if (!keep) throw new Error('mergeTopicEntries: nothing to merge with');
  const said = new Set(topicLines(fields));
  const added: string[] = [];
  for (const line of olds.flatMap(old => topicLines(old)))
    if (!said.has(line)) {
      said.add(line);
      added.push(line);
    }
  const text = [fields.text.trimEnd(), ...added].join('\n');
  const tags = normalizeTopicTags([...fields.tags, ...olds.flatMap(old => old.tags)]);
  const [rows] = await db.query<[TopicRecord[]]>(
    'UPDATE $id SET tags = fn::tag_refs($tags), text = $text, rule = $rule ?? rule, source = $source ?? source',
    { id: keep.id, tags, text, rule: fields.rule?.trim(), source: fields.source },
  );
  for (const old of rest) await deleteTopicEntry(db, old.id);
  const merged = rows?.[0];
  if (!merged) throw new Error('mergeTopicEntries: UPDATE returned no row');
  return merged;
}

/** What a split into `parts` would lose from `entry`: lines no part says, tags no part carries. */
export function splitLoss(
  entry: TopicRecord,
  parts: readonly { tags: readonly string[]; text: string; rule?: string }[],
): { lines: string[]; tags: string[] } {
  const said = new Set(parts.flatMap(part => topicLines(part)));
  const carried = new Set(parts.flatMap(part => normalizeTopicTags(part.tags)));
  return {
    lines: topicLines(entry).filter(line => !said.has(line)),
    tags: entry.tags.filter(tag => !carried.has(tag)),
  };
}

/**
 * LOSSLESS SPLIT: one entry becomes `parts`, the first in place (its id, source and age kept), the
 * rest new rows from the same source. The caller has already checked `splitLoss` is empty.
 */
export async function splitTopicEntry(
  db: Surreal,
  entry: TopicRecord,
  parts: readonly { tags: readonly string[]; text: string; rule: string }[],
): Promise<TopicRecord[]> {
  const [first, ...rest] = parts;
  const [rows] = await db.query<[TopicRecord[]]>(
    'UPDATE $id SET tags = fn::tag_refs($tags), text = $text, rule = $rule',
    { id: entry.id, tags: normalizeTopicTags(first.tags), text: first.text, rule: first.rule.trim() },
  );
  const out = rows?.[0] ? [rows[0]] : [];
  for (const part of rest)
    out.push((await addTopicEntry(db, { ...part, source: entry.source })).entry);
  return out;
}

/** Words a title or rule line is compared by: alphanumeric runs of 3+ characters. */
function overlapWords(entry: { text: string; rule?: string }): Set<string> {
  const title = entry.text.split('\n').find(l => l.trim() !== '') ?? '';
  return new Set(wordsOf(`${title} ${entry.rule ?? ''}`).filter(w => w.length >= 3));
}

/**
 * How alike two entries' title + rule words have to be (Jaccard) before filing one beside the other
 * is stopped as a likely duplicate. Lexical on purpose: the embedder is absent in tests and in a
 * VSIX install (`rankTopicsFor`), and a duplicate rule restates the same subject in mostly the same
 * words. A false stop costs one resend with `distinct: true`.
 */
const TOPIC_OVERLAP_BAR = 0.5;

/** Existing entries under any of `tags` that the new rule likely restates, most alike first. */
export async function findOverlappingEntries(
  db: Surreal,
  fields: { tags: readonly string[]; text: string; rule?: string },
): Promise<TopicRecord[]> {
  const mine = overlapWords(fields);
  if (mine.size === 0) return [];
  const subjects = normalizeTopicTags(fields.tags).filter(tag => !isScopeTag(tag));
  return (await listTopicEntries(db, subjects))
    .map(entry => {
      const theirs = overlapWords(entry);
      const shared = [...mine].filter(w => theirs.has(w)).length;
      return { entry, score: shared / (mine.size + theirs.size - shared) };
    })
    .filter(row => row.score >= TOPIC_OVERLAP_BAR && row.entry.text !== fields.text)
    .sort((a, b) => b.score - a.score)
    .map(row => row.entry);
}

/** Every entry filed under ANY of `tags` (OR, among its other tags), each once, in authoring
 *  order. Empty when nothing was filed under any of them. */
export async function listTopicEntries(
  db: Surreal,
  tags: string | readonly string[],
): Promise<TopicRecord[]> {
  const wanted = normalizeTopicTags(typeof tags === 'string' ? [tags] : tags);
  if (wanted.length === 0) return [];
  const [rows] = await db.query<[TopicRecord[]]>(
    `SELECT * FROM topic WHERE tags CONTAINSANY (SELECT VALUE id FROM tag WHERE name IN $tags) ORDER BY ${TOPICS_OLDEST_FIRST}`,
    { tags: wanted },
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
 * Every entry grouped under EACH of its tags, tags in first-seen order and entries in authoring
 * order — an entry with two tags is listed under both.
 */
export function groupTopicEntriesByTag(entries: readonly TopicRecord[]): Map<string, TopicRecord[]> {
  const byTag = new Map<string, TopicRecord[]>();
  for (const entry of entries)
    for (const tag of entry.tags) byTag.set(tag, [...(byTag.get(tag) ?? []), entry]);
  return byTag;
}

/**
 * THE INDEX ITSELF: every tag that has context, with how many entries it carries, tag order.
 * This is the list a reader scans to decide which topics are relevant to what it is doing — the
 * skill-description move the user asked for — so it is sorted by TAG, not by write time. An entry
 * with several tags counts under each.
 */
export async function listTopicTags(db: Surreal): Promise<{ tag: string; entries: number }[]> {
  return [...groupTopicEntriesByTag(await listAllTopicEntries(db))]
    .map(([tag, entries]) => ({ tag, entries: entries.length }))
    .sort((a, b) => (a.tag < b.tag ? -1 : a.tag > b.tag ? 1 : 0));
}

/** Resolves an entry's short id (`t` + 6 base36 chars, minted by `newTopicId`) to its row. */
export async function findTopicEntryById(
  db: Surreal,
  id: string,
): Promise<TopicRecord | undefined> {
  const bare = id.replace(/^topic:⟨?|⟩$/g, '');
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

/** Every entry triage split from one guidance message, in authoring order. */
export async function listTopicEntriesFromSource(
  db: Surreal,
  source: RecordId<'message'>,
): Promise<TopicRecord[]> {
  const [rows] = await db.query<[TopicRecord[]]>(
    `SELECT * FROM topic WHERE source = $source ORDER BY ${TOPICS_OLDEST_FIRST}`,
    { source },
  );
  return rows ?? [];
}

/**
 * The user's DIRECT EDIT of one entry's tags and text — no triage. Held to the same checks triage
 * files by (`pickRuleTag`, `ruleTextProblem`), so an edit cannot coin a tag or a title triage
 * would refuse. Other entries, including those from the same message, are untouched.
 */
export async function editTopicEntry(
  db: Surreal,
  id: RecordId<'topic'>,
  fields: { tags: readonly string[]; text: string; rule?: string },
): Promise<{ entry: TopicRecord } | { refused: string }> {
  const asked = normalizeTopicTags(fields.tags);
  if (asked.length === 0) return { refused: 'give at least one tag.' };
  const known = (await listTopicTags(db)).map(t => t.tag);
  const aliases = await tagAliases(db);
  const tags: string[] = [];
  for (const tag of asked) {
    const picked = pickRuleTag(tag, known, aliases);
    if ('refused' in picked) return { refused: picked.refused };
    tags.push(picked.tag);
    if (!known.includes(picked.tag)) known.push(picked.tag);
  }
  const problem = ruleTextProblem(fields.text);
  if (problem) return { refused: problem };
  // An edit that leaves the rule line out keeps the stored one; one that sends it is held to it.
  const ruleProblem = fields.rule === undefined ? undefined : ruleLineProblem(fields.rule);
  if (ruleProblem) return { refused: ruleProblem };
  const [rows] = await db.query<[TopicRecord[]]>(
    'UPDATE $id SET tags = fn::tag_refs($tags), text = $text, rule = $rule ?? rule',
    { id, tags, text: fields.text, rule: fields.rule?.trim() },
  );
  const entry = rows?.[0];
  if (!entry) return { refused: `no entry ${String(id.id)} in the index.` };
  return { entry };
}

/**
 * REGENERATE from an adjusted message: every entry split from `source` is removed and the new
 * words go back to triage as guidance, so an agent splits them again. The old message stays
 * processed; the new one links the entries triage files from it.
 */
export async function regenerateGuidance(
  db: Surreal,
  source: RecordId<'message'>,
  text: string,
): Promise<MessageRecord> {
  const [found] = await db.query<[{ guidance_scope?: string[]; guidance_agent_places?: boolean }[]]>(
    'SELECT guidance_scope, guidance_agent_places FROM $source',
    { source },
  );
  await db.query('DELETE topic WHERE source = $source', { source });
  return captureGuidance(db, text, found?.[0]?.guidance_scope ?? [], found?.[0]?.guidance_agent_places === true);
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

/** Lowercased alphanumeric runs. `mobile-app/ui` → mobile, app, ui; the slug separators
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

  const byTag = groupTopicEntriesByTag(all);
  // Scope tags are applied by code, never judged onto a task — and listing them would show one
  // lane's rules to every other lane.
  const tags = [...byTag.keys()].filter(tag => !isScopeTag(tag));
  if (tags.length === 0) return [];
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

/**
 * An entry's TITLE: its first non-blank line, clamped. Authors are told to open every entry with a
 * short declarative title line (`{"help":"topic"}`), so the title is read from the text rather
 * than stored beside it — a stored copy could drift from the rule it names.
 */
export function topicTitle(entry: TopicRecord): string {
  const first = entry.text.split('\n').find(line => line.trim() !== '')?.trim() ?? '';
  return first.length > TOPIC_DESCRIPTION_CHARS
    ? `${first.slice(0, TOPIC_DESCRIPTION_CHARS)}…`
    : first;
}

/**
 * A title as agents are shown it: followed by EVERY tag its entry carries, so a reader who found it
 * through one tag sees the others and can skip a rule about a subject it does not care about
 * (user note dx0697db).
 */
export function topicTitleWithTags(entry: TopicRecord): string {
  return `${topicTitle(entry)}  · tags: ${entry.tags.join(', ')}`;
}

/** The first entry's title with its tags — a tag with no entries cannot reach here. */
function describeTopic(entries: readonly TopicRecord[]): string {
  return entries[0] ? topicTitleWithTags(entries[0]) : '';
}

/**
 * THE READ THE INJECTION IS BUILT FROM: everything filed under the tags a task carries, grouped,
 * in the ORDER THE TAGS WERE GIVEN — a task's own tag order, which is the order a reader judged
 * the subjects in and therefore the order the rules should be read in.
 *
 * Each entry appears ONCE, under the first given tag it carries: an entry filed under two tags
 * the task both carries is one rule, and printing it twice would read as two.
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
  options: { lane?: GuidanceLane } = {},
): Promise<{ tag: string; entries: TopicRecord[] }[]> {
  const wanted = normalizeTopicTags(tags);
  if (wanted.length === 0) return [];
  const [rows] = await db.query<[TopicRecord[]]>(
    `SELECT * FROM topic WHERE tags CONTAINSANY (SELECT VALUE id FROM tag WHERE name IN $tags) ORDER BY ${TOPICS_OLDEST_FIRST}`,
    { tags: wanted },
  );
  const byTag = new Map<string, TopicRecord[]>();
  // `lane` given = a worker of that lane is reading: entries scoped to other lanes are not its.
  // A moment's entries are read at that moment alone (`listMomentEntries`).
  const fit = (r: TopicRecord) =>
    !r.tags.some(isMomentTag) && (!('lane' in options) || entryFitsLane(r, options.lane));
  for (const row of (rows ?? []).filter(fit)) {
    const tag = wanted.find(t => row.tags.includes(t));
    if (tag) byTag.set(tag, [...(byTag.get(tag) ?? []), row]);
  }
  return wanted.flatMap(tag => {
    const entries = byTag.get(tag);
    return entries ? [{ tag, entries }] : [];
  });
}

/** Every entry for `moment` that reaches a `lane` worker, oldest first — subject-free ones and
 *  subject-tagged ones alike; the worker picks which subjects fit (`moment` page). */
export async function listMomentEntries(
  db: Surreal,
  moment: GuidanceMoment,
  lane: GuidanceLane,
): Promise<TopicRecord[]> {
  const [rows] = await db.query<[TopicRecord[]]>(
    `SELECT * FROM topic WHERE tags CONTAINSANY (SELECT VALUE id FROM tag WHERE name = $tag) ORDER BY ${TOPICS_OLDEST_FIRST}`,
    { tag: momentTag(moment) },
  );
  return (rows ?? []).filter(r => entryFitsLane(r, lane));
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
 * the question", which for `mobile-app/ui` means the ask has to name at least two of mobile,
 * app, ui.
 *
 * The lexical half also needs at least TWO of the tag's words in the ask: a one-word tag scores 1
 * on any ask that says it once, and `tracker` is said by every question in this repo, often only
 * inside a path like `src/tracker/step.ts`. That settled 2 of task 9ptvq7's 4 questions from an
 * unrelated `tracker` entry.
 */
const TOPIC_ANSWER_BAR = 0.6;

/**
 * The cosine half's own bar. Measured 2026-10-04 with the real embedder: asks that an entry does
 * NOT answer, but that share its codebase and vocabulary, scored 0.62-0.66 against it; genuine
 * matches scored 0.35-0.71. 0.75 sits above every false match seen, so cosine alone settles only a
 * near-restatement and everything else goes to the worker with the entries printed.
 */
const TOPIC_ANSWER_COSINE_BAR = 0.75;

/** Fewest distinct tag words the ask must contain before the lexical half may answer. */
const TOPIC_ANSWER_MIN_TAG_WORDS = 2;

/**
 * DOES THE INDEX ALREADY ANSWER THIS? The closest entry filed under a tag the task CARRIES, if it
 * clears `TOPIC_ANSWER_BAR` against the question's own words.
 *
 * Only the tags passed in, never the whole index: a tag nobody judged to apply to this task has not
 * been accepted as governing it, and answering a worker out of an unvetted subject is how the index
 * would start inventing rules. The judging step is `{"page":"topic","task":"<id>"}`, and it stays
 * the gate — the one exception is `TRIGGER_TAGS`, which the caller adds for every task.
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
  options: { semantic?: boolean; lane?: GuidanceLane } = {},
): Promise<TopicAnswer | undefined> {
  const carried = await listTopicEntriesForTags(
    db,
    tags,
    'lane' in options ? { lane: options.lane } : {},
  );
  if (carried.length === 0) return undefined;

  const wanted = new Set(normalizeTopicTags(tags));
  const flat = carried.flatMap(({ entries }) => entries);
  const vectors =
    options.semantic === false
      ? undefined
      : await embedBatch([askText, ...flat.map(entry => topicSubjectText(entry.tags.join(' '), [entry]))]);
  const askWords = new Set(wordsOf(askText));

  const best = flat
    .map((entry, i) => {
      const cosine = vectors ? cosineSimilarity(vectors[0], vectors[i + 1]) : Number.NaN;
      // The carried tag the ask names best answers for the entry — only tags the task carries,
      // for the reason above. A trigger tag names a moment, not a subject: an ask that happens to
      // say "question" is no closer to a `question` entry than one that does not.
      const [lexical, tag] = entry.tags
        .filter(t => wanted.has(t))
        .map(t => {
          const hits = new Set(wordsOf(t).filter(w => askWords.has(w))).size;
          const named = !isScopeTag(t) && hits >= TOPIC_ANSWER_MIN_TAG_WORDS;
          return [named ? tagWordHitRate(t, askWords) : 0, t] as const;
        })
        .reduce((a, b) => (b[0] > a[0] ? b : a));
      return {
        entry,
        relevance: Math.max(cosine >= TOPIC_ANSWER_COSINE_BAR ? cosine : 0, lexical),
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
