import type { Surreal } from 'surrealdb';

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
