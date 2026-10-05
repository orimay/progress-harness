import { RecordId, type Surreal } from 'surrealdb';

/**
 * `skill` and `skill_tag` tables — the skills agents are offered and the tags they are found by
 * (`skills` page, `skills-page.ts`). The HOST writes them: it hashes each skill, syncs the list
 * here, tags whatever comes back untagged with one Haiku call, and stores the answer. A lane only
 * reads.
 */

/** One skill as the host sees it. `hash` is whatever the host decides changes its tags. */
export interface SkillInput {
  name: string;
  hash: string;
  description: string;
  location?: string;
}

export interface SkillRow extends SkillInput {
  /** Absent = not tagged for this hash yet. */
  tags?: string[];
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

/** Stores a tagging run's answer: each skill's tags (and description, when the run read one the
 *  host had not), and the meaning of every tag it coined. Unknown skill names are ignored. */
export async function storeSkillTags(
  db: Surreal,
  tagged: Record<string, { tags: string[]; description?: string }>,
  meanings: Record<string, string>,
): Promise<number> {
  const known = new Set((await listSkills(db)).map(s => s.name));
  let stored = 0;
  for (const [name, { tags, description }] of Object.entries(tagged)) {
    if (!known.has(name)) continue;
    const id = new RecordId('skill', name);
    if (description) await db.query('UPDATE $id SET tags = $tags, description = $description', { id, tags, description });
    else await db.query('UPDATE $id SET tags = $tags', { id, tags });
    stored++;
  }
  for (const [tag, meaning] of Object.entries(meanings)) {
    await db.query('UPSERT $id SET meaning = $meaning', { id: new RecordId('skill_tag', tag), meaning });
  }
  return stored;
}
