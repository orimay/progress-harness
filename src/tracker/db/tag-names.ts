import { RecordId, type Surreal } from 'surrealdb';

/**
 * Task, context, topic and skill rows hold `record<tag>` links (schema.ts), so a rename touches
 * the `tag` row alone. Pages and code speak names. This wraps `db.query` once, where a connection
 * is made, so every `tag` id in any result reads as that tag's name — one batched lookup per
 * result that holds one, and no read site that can forget it. Writes turn names into ids with
 * `fn::tag_refs` in the query itself.
 */
export function readTagNames(db: Surreal): Surreal {
  const query = db.query.bind(db);
  db.query = ((...args: Parameters<typeof query>) =>
    query(...args).then(async result => {
      const ids = new Map<string, RecordId>();
      collect(result, ids);
      if (ids.size === 0) return result;
      // `SELECT ... FROM $ids` over record ids fails on the wasm engine ("Specify a database").
      const [rows] = await query<[{ id: RecordId; name: string }[]]>(
        'RETURN $ids.map(|$i| { id: $i, name: $i.name })',
        { ids: [...ids.values()] },
      );
      const names = new Map((rows ?? []).map(r => [String(r.id), r.name]));
      return replace(result, names);
    })) as typeof db.query;
  return db;
}

function isTagId(value: unknown): value is RecordId {
  return value instanceof RecordId && value.table.name === 'tag';
}

/** Plain arrays and objects only: a Date, Uuid or other SDK value holds no row fields. */
function isContainer(value: unknown): value is Record<string, unknown> | unknown[] {
  if (Array.isArray(value)) return true;
  if (value === null || typeof value !== 'object') return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function collect(value: unknown, ids: Map<string, RecordId>): void {
  if (isTagId(value)) ids.set(String(value), value);
  else if (Array.isArray(value)) {
    // An embedding is hundreds of floats; one look at the head skips it.
    if (typeof value[0] === 'number') return;
    for (const item of value) collect(item, ids);
  } else if (isContainer(value)) for (const item of Object.values(value)) collect(item, ids);
}

/** A tag id whose row is gone keeps its id text, so nothing reads as a name it never had. */
function replace(value: unknown, names: Map<string, string>): unknown {
  if (isTagId(value)) return names.get(String(value)) ?? String(value);
  if (Array.isArray(value)) {
    if (typeof value[0] === 'number') return value;
    for (let i = 0; i < value.length; i++) value[i] = replace(value[i], names);
  } else if (isContainer(value)) {
    const row = value as Record<string, unknown>;
    for (const key of Object.keys(row)) row[key] = replace(row[key], names);
  }
  return value;
}
