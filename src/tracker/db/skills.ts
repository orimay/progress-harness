import { RecordId, type Surreal } from 'surrealdb';

/**
 * `skill` and `skill_tag` tables — the skills agents are offered and the tags they are found by
 * (`skills` page, `skills-page.ts`). The HOST syncs the list (hashed) and fills built-in
 * descriptions; a TASK-LANE worker tags what is untagged, through one `skill-tagging` task the sync
 * files. Other lanes only read.
 */

/** One skill as the host sees it. `hash` is whatever the host decides changes its tags. */
export interface SkillInput {
  name: string;
  hash: string;
  description: string;
  location?: string;
}

export interface SkillRow extends SkillInput {
  /** Absent = not tagged for this hash yet. Empty = the model is never offered it: hidden. */
  tags?: string[];
}

/** The tag every skill-tagging task carries, so a sync files no second one while it is open. */
export const TAGGING_TASK_TAG = 'skill-tagging';

/** The open skill-tagging task's id, if any. */
export async function openTaggingTask(db: Surreal): Promise<RecordId | undefined> {
  const [rows] = await db.query<[{ id: RecordId }[]]>(
    "SELECT id FROM task WHERE tags CONTAINS $tag AND state NOT IN ['done', 'archived'] LIMIT 1",
    { tag: TAGGING_TASK_TAG },
  );
  return rows?.[0]?.id;
}

export async function listSkills(db: Surreal): Promise<SkillRow[]> {
  const [rows] = await db.query<[(Omit<SkillRow, 'name'> & { id: RecordId })[]]>('SELECT * FROM skill');
  return (rows ?? [])
    .map(({ id, ...row }) => ({ ...row, name: String(id.id) }))
    .sort((a, b) => a.name.localeCompare(b.name));
}

/** Every tag with its one-line meaning. */
export async function listSkillTags(db: Surreal): Promise<Record<string, string>> {
  const [rows] = await db.query<[{ id: RecordId; meaning: string }[]]>('SELECT * FROM skill_tag');
  return Object.fromEntries((rows ?? []).map(r => [String(r.id.id), r.meaning]));
}

/**
 * Makes the table hold exactly `catalog`: a new skill or a changed hash is written untagged, an
 * unchanged one keeps its tags, a skill no longer offered is removed. A row whose description
 * the host could not read keeps the stored one (built-ins are described by a later tagging run).
 * Returns the names still untagged — new, changed, or left untagged by a failed tagging run.
 */
export async function syncSkills(db: Surreal, catalog: SkillInput[]): Promise<string[]> {
  const stored = new Map((await listSkills(db)).map(s => [s.name, s]));
  const untagged: string[] = [];
  for (const skill of catalog) {
    const had = stored.get(skill.name);
    stored.delete(skill.name);
    const id = new RecordId('skill', skill.name);
    if (had && had.hash === skill.hash) {
      const description = skill.description || had.description;
      if (description !== had.description || skill.location !== had.location) {
        await db.query('UPDATE $id SET description = $description, location = $location', {
          id,
          description,
          location: skill.location,
        });
      }
      if (!had.tags) untagged.push(skill.name);
      continue;
    }
    await db.query('UPSERT $id CONTENT $row', {
      id,
      row: { hash: skill.hash, description: skill.description, location: skill.location },
    });
    untagged.push(skill.name);
  }
  for (const name of stored.keys()) await db.query('DELETE $id', { id: new RecordId('skill', name) });
  return untagged;
}

/** Stores each skill's tags and/or description (the host fills built-in descriptions, a worker
 *  the tags), and the meaning of every tag coined. Unknown skill names are ignored. */
export async function storeSkillTags(
  db: Surreal,
  tagged: Record<string, { tags?: string[]; description?: string }>,
  meanings: Record<string, string>,
): Promise<number> {
  const known = new Set((await listSkills(db)).map(s => s.name));
  let stored = 0;
  for (const [name, { tags, description }] of Object.entries(tagged)) {
    if (!known.has(name)) continue;
    const id = new RecordId('skill', name);
    if (tags) await db.query('UPDATE $id SET tags = $tags', { id, tags });
    if (description) await db.query('UPDATE $id SET description = $description', { id, description });
    stored++;
  }
  for (const [tag, meaning] of Object.entries(meanings)) {
    await db.query('UPSERT $id SET meaning = $meaning', { id: new RecordId('skill_tag', tag), meaning });
  }
  return stored;
}
