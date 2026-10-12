import type { Surreal } from 'surrealdb';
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
    `array::distinct(array::flatten(array::concat(
       (SELECT VALUE name FROM tag WHERE name IN $names),
       (SELECT VALUE tags FROM task WHERE tags CONTAINSANY $names),
       (SELECT VALUE tags FROM context WHERE tags CONTAINSANY $names),
       (SELECT VALUE tags FROM topic WHERE tags CONTAINSANY $names),
       (SELECT VALUE tags FROM skill WHERE tags CONTAINSANY $names))))`,
    { names: asked },
  );
  const have = new Set(known ?? []);
  return asked.filter(n => !have.has(n));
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
