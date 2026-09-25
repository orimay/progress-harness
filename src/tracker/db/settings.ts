import { RecordId, type Surreal } from 'surrealdb';

/**
 * Tracker-wide settings the USER sets (schema.ts "setting" table), one row per key at
 * `setting:<key>`. Every value is a string; a key never written reads back as `undefined`.
 */
export const SettingKey = {
  /** `"true"` = a finding a worker parks goes straight to triage, no approval asked. */
  findingAutoaccept: 'finding_autoaccept',
  /** The user's standing instruction on which findings to keep and which to discard. */
  findingPolicy: 'finding_policy',
} as const;
export type SettingKey = (typeof SettingKey)[keyof typeof SettingKey];

export async function readSetting(db: Surreal, key: SettingKey): Promise<string | undefined> {
  const [rows] = await db.query<[{ value: string }[]]>('SELECT * FROM $id', {
    id: new RecordId('setting', key),
  });
  return rows?.[0]?.value;
}

/** Writes `value`, or removes the key when `value` is empty. */
export async function writeSetting(db: Surreal, key: SettingKey, value: string): Promise<void> {
  const id = new RecordId('setting', key);
  if (value === '') await db.query('DELETE $id', { id });
  else await db.query('UPSERT $id SET value = $value', { id, value });
}

export interface FindingSettings {
  autoaccept: boolean;
  /** Empty when the user has stated none. */
  policy: string;
}

/** Both finding settings in one select, for the board's single-transaction read (`readBoard`). A
 *  key never written is simply absent from the answer. */
export const FINDING_SETTINGS_QUERY = `SELECT id, value FROM [setting:${SettingKey.findingAutoaccept}, setting:${SettingKey.findingPolicy}]`;

/** `FINDING_SETTINGS_QUERY`'s rows, read the way `readFindingSettings` reads them. */
export function foldFindingSettings(rows: { id: RecordId; value: string }[]): FindingSettings {
  const value = (key: SettingKey) => rows.find(r => r.id.id === key)?.value;
  return {
    autoaccept: value(SettingKey.findingAutoaccept) === 'true',
    policy: value(SettingKey.findingPolicy) ?? '',
  };
}

export async function readFindingSettings(db: Surreal): Promise<FindingSettings> {
  const [autoaccept, policy] = await Promise.all([
    readSetting(db, SettingKey.findingAutoaccept),
    readSetting(db, SettingKey.findingPolicy),
  ]);
  return { autoaccept: autoaccept === 'true', policy: policy ?? '' };
}
