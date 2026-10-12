import type { RecordId, Surreal } from 'surrealdb';
import { embed, embeddingText } from '../embed.ts';
import { isScopeTag } from './topics.ts';

/**
 * `tag` table — one row per tag name with its one-line description, so a tagger reads what a tag
 * means beside its name. Pages speak names; the row's generated id is internal.
 */

/** Every described tag: name → description. */
export async function listTagDescriptions(db: Surreal): Promise<Record<string, string>> {
  const [rows] = await db.query<[{ name: string; description: string }[]]>(
    'SELECT name, description FROM tag WHERE description != NONE',
  );
  return Object.fromEntries((rows ?? []).map(r => [r.name, r.description]));
}

/** Writes each tag's description, creating the row for a name that has none. */
export async function describeTags(db: Surreal, descriptions: Record<string, string>): Promise<void> {
  for (const [name, description] of Object.entries(descriptions)) {
    await db.query('UPSERT tag SET name = $name, description = $description WHERE name = $name', {
      name,
      description,
    });
  }
}

/**
 * The names in `names` that would be NEW tags with no description: no `tag` row, on no task,
 * context, topic or skill row, and absent from `descriptions`. A page refuses these, so every tag
 * says what it means from the moment it exists. Scope tags (`isScopeTag`) are named by code only.
 */
export async function undescribedNewTags(
  db: Surreal,
  names: readonly string[],
  descriptions: Record<string, string> = {},
): Promise<string[]> {
  const asked = [...new Set(names)].filter(n => !isScopeTag(n) && !descriptions[n]?.trim());
  if (asked.length === 0) return [];
  const [known] = await db.query<[string[]]>(
    `SELECT VALUE name FROM tag WHERE name IN $names`,
    { names: asked },
  );
  const have = new Set(known ?? []);
  return asked.filter(n => !have.has(n));
}

/**
 * The names in `names` that would be NEW tags shaped like one task's label, not a topic later
 * tasks share: a tag is one or two lowercase words ("webview", "worker-registry"); an id, a number,
 * a test probe name or a three-word phrase is not. Left unchecked, taggers made 90 of 150 tags in
 * this folder single-use (task cumqe5yznfpmkwyfiiav). Existing tags pass: rename-tag merges those.
 */
export async function taskUniqueNewTags(db: Surreal, names: readonly string[]): Promise<string[]> {
  const odd = [...new Set(names)].filter(n => !isScopeTag(n) && !/^[a-z]{2,}(-[a-z]{2,})?$/.test(n));
  if (odd.length === 0) return [];
  const [known] = await db.query<[string[]]>(`SELECT VALUE name FROM tag WHERE name IN $names`, { names: odd });
  const have = new Set(known ?? []);
  return odd.filter(n => !have.has(n));
}

/** The refusal text for `taskUniqueNewTags`: a tag names a shared topic, and the shape to send. */
export function taskUniqueTagRefusal(odd: readonly string[]): { problem: string; fix: string } {
  return {
    problem: `new tag${odd.length === 1 ? '' : 's'} ${odd.map(n => `"${n}"`).join(', ')} name${odd.length === 1 ? 's' : ''} one task, not a topic. Tag = reusable topic many tasks share — never task, id, test name or one-off detail. Nothing was written.`,
    fix: 'Reuse an existing tag, or send a topic: one or two lowercase words, hyphen between, no digits — "webview", "worker-registry". No topic fits? Send no tag.',
  };
}

/** The refusal text for `undescribedNewTags`: which names, and the exact field to send. */
export function newTagRefusal(missing: readonly string[]): { problem: string; fix: string } {
  const example = JSON.stringify(Object.fromEntries(missing.map(n => [n, '<what this tag means, one line>'])));
  return {
    problem: `new tag${missing.length === 1 ? '' : 's'} ${missing.map(n => `"${n}"`).join(', ')} without a description. Nothing was written.`,
    fix: `Reuse an existing tag, or describe each new one: add "tagDescriptions": ${example}.`,
  };
}

/** Every alias: alias → the tag it names (`tag.aliases`). `pickRuleTag` refuses an alias as a new
 *  tag and names the tag instead, so one subject is never filed under two words. */
export async function tagAliases(db: Surreal): Promise<Record<string, string>> {
  const [rows] = await db.query<[{ name: string; aliases: string[] }[]]>(
    'SELECT name, aliases FROM tag WHERE array::len(aliases) > 0',
  );
  return Object.fromEntries((rows ?? []).flatMap(r => r.aliases.map(alias => [alias, r.name])));
}

/** A tag's aliases, or `undefined` when no `tag` row carries `name`. */
export async function aliasesOf(db: Surreal, name: string): Promise<string[] | undefined> {
  const [rows] = await db.query<[{ aliases: string[] }[]]>('SELECT aliases FROM tag WHERE name = $name', { name });
  return rows?.[0]?.aliases;
}

/**
 * Adds and removes aliases on the tag `name`. Refused, writing nothing: no such tag, a scope tag
 * on either side, an alias that is a tag itself, or one another tag already holds.
 */
export async function editTagAliases(
  db: Surreal,
  name: string,
  add: readonly string[],
  remove: readonly string[],
): Promise<{ aliases: string[] } | { refused: string }> {
  if (isScopeTag(name)) return { refused: `"${name}" is a scope tag — code names it, it takes no aliases.` };
  const current = await aliasesOf(db, name);
  if (current === undefined) return { refused: `no tag "${name}".` };
  const owners = await tagAliases(db);
  const [tags] = await db.query<[string[]]>('SELECT VALUE name FROM tag WHERE name IN $add', { add });
  for (const alias of add) {
    if (isScopeTag(alias)) return { refused: `"${alias}" is a scope tag, never an alias.` };
    if (alias === name || (tags ?? []).includes(alias))
      return { refused: `"${alias}" is a tag itself — an alias is a word no row is filed under.` };
    if (owners[alias] && owners[alias] !== name)
      return { refused: `"${alias}" is already an alias of "${owners[alias]}" — remove it there first.` };
  }
  const aliases = [...new Set([...current.filter(a => !remove.includes(a)), ...add])];
  await db.query('UPDATE tag SET aliases = $aliases WHERE name = $name', { name, aliases });
  return { aliases };
}

/** A name only code gives: the closed scope tags, and anything under their `lane/`/`moment/` prefixes. */
function isScopeName(name: string): boolean {
  return isScopeTag(name) || name.startsWith('lane/') || name.startsWith('moment/');
}

/**
 * Renames the tag `from` to `to`. A free `to` renames the one `tag` row — every row links it by id,
 * so nothing else is written. A `to` that is already a tag merges onto it: task, context, topic and
 * skill rows repoint from the loser id to the survivor, which keeps its description (or takes the
 * loser's when it had none) and gains the loser's aliases; the loser row goes. One transaction.
 * Every task carrying the tag afterwards is re-embedded, since its tag names are embedding text.
 * Refused, writing nothing: a scope tag on either side, no tag `from`, `from` = `to`, or a `to`
 * that is another tag's alias.
 */
export async function renameTag(
  db: Surreal,
  from: string,
  to: string,
  embedFn: (text: string) => Promise<number[]> = embed,
): Promise<{ merged: boolean; reembedded: number } | { refused: string }> {
  for (const name of [from, to])
    if (isScopeName(name)) return { refused: `"${name}" is a scope tag — code names it, it is never renamed.` };
  if (from === to) return { refused: `"${from}" is already that name.` };
  if ((await aliasesOf(db, from)) === undefined) return { refused: `no tag "${from}".` };
  const owner = (await tagAliases(db))[to];
  if (owner && owner !== from)
    return { refused: `"${to}" is an alias of "${owner}" — rename onto "${owner}", or remove the alias first.` };
  const merged = (await aliasesOf(db, to)) !== undefined;
  const ref = { from, to };
  await db.query(
    merged
      ? `BEGIN TRANSACTION;
         LET $loser = (SELECT * FROM tag WHERE name = $from)[0];
         LET $winner = (SELECT * FROM tag WHERE name = $to)[0];
         LET $swap = |$tags| array::distinct($tags.map(|$t| IF $t = $loser.id { $winner.id } ELSE { $t }));
         UPDATE task SET tags = $swap(tags) WHERE tags CONTAINS $loser.id;
         UPDATE context SET tags = $swap(tags) WHERE tags CONTAINS $loser.id;
         UPDATE topic SET tags = $swap(tags) WHERE tags CONTAINS $loser.id;
         UPDATE skill SET tags = $swap(tags) WHERE tags CONTAINS $loser.id;
         DELETE $loser.id;
         UPDATE $winner.id SET description = description ?? $loser.description,
           aliases = array::union(aliases, $loser.aliases);
         COMMIT TRANSACTION;`
      : `UPDATE tag SET name = $to, aliases = aliases.filter(|$a| $a != $to) WHERE name = $from`,
    ref,
  );
  const [tasks] = await db.query<
    [{ id: RecordId<'task'>; title: string; summary: string; tags: string[]; acs?: string[]; dx_notes?: string }[]]
  >('SELECT id, title, summary, tags, acs, dx_notes FROM task WHERE tags.name CONTAINS $to', ref);
  for (const task of tasks ?? []) {
    const embedding = await embedFn(embeddingText(task));
    await db.query('UPDATE $id SET embedding = $embedding', { id: task.id, embedding });
  }
  return { merged, reembedded: (tasks ?? []).length };
}
