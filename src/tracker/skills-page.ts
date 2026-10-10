/**
 * THE `skills` PAGE'S TEXT — skills by tag. A lane's CLI lists skills by name only (or not at all,
 * on OpenCode), so the brief carries one tag line and the lane pulls full descriptions here, by
 * tag, by words, or all of them. A task-lane worker tags new skills from the `untagged` view.
 * Pure: `runSkills` in `step.ts` reads the rows and prints.
 */
import type { SkillRow } from './db/skills.ts';

const UNTAGGED = 'untagged';

/** Tag -> skill names, tags sorted, untagged skills last. */
function byTag(rows: SkillRow[]): Map<string, string[]> {
  const map = new Map<string, string[]>();
  for (const row of rows) {
    for (const tag of row.tags?.length ? row.tags : [UNTAGGED]) {
      map.set(tag, [...(map.get(tag) ?? []), row.name]);
    }
  }
  const tags = [...map.keys()].filter(t => t !== UNTAGGED).sort();
  if (map.has(UNTAGGED)) tags.push(UNTAGGED);
  return new Map(tags.map(t => [t, map.get(t)!.sort()]));
}

/** The brief's skill block: one `tag: names` line, and how to pull. Empty with no skills. */
export function skillsBrief(rows: SkillRow[]): string {
  if (rows.length === 0) return '';
  const line = [...byTag(rows)].map(([tag, names]) => `${tag}: ${names.join(', ')}`).join(' · ');
  return [
    'SKILLS — CLI lists names only (or none). Pick by tag:',
    `  ${line}`,
    'Work touch tag? Read its skills first, at start or mid-run:',
    `  guide step '{"page":"skills","tags":["<tag>"]}'`,
    'Prints full description + SKILL.md path. Load: Skill tool with name; no Skill tool = Read SKILL.md.',
    'No tag fit: {"page":"skills","search":"<words>"} or {"page":"skills","all":true}.',
  ].join('\n');
}

function describe(row: SkillRow): string {
  return [
    `- ${row.name}${row.tags?.length ? ` [${row.tags.join(', ')}]` : ''}`,
    `  ${row.description || '(no description)'}`,
    ...(row.location ? [`  SKILL.md: ${row.location}`] : []),
  ].join('\n');
}

/** Character-bigram overlap, for naming the nearest tags to one nobody has. */
function closeness(a: string, b: string): number {
  const grams = (s: string) => new Set([...s].slice(1).map((c, i) => s[i] + c));
  const x = grams(a);
  const y = grams(b);
  let shared = 0;
  for (const g of x) if (y.has(g)) shared++;
  return (2 * shared) / Math.max(1, x.size + y.size);
}

/**
 * Skills under ANY asked tag, deduped. An asked tag nobody has falls back to every tag holding it
 * as a substring (`chart` finds `make-chart`); one that matches nothing names the nearest tags.
 */
export function skillsForTags(rows: SkillRow[], asked: string[], meanings: Record<string, string>): string {
  const tags = byTag(rows);
  const out: string[] = [];
  const hit = new Set<string>();
  for (const raw of asked) {
    const want = raw.trim().toLowerCase();
    if (!want) continue;
    const matched = tags.has(want) ? [want] : [...tags.keys()].filter(t => t.includes(want));
    if (matched.length === 0) {
      const near = [...tags.keys()]
        .sort((a, b) => closeness(want, b) - closeness(want, a))
        .slice(0, 5);
      out.push(`No tag "${raw}". Nearest: ${near.join(', ') || '(none)'}.`);
      continue;
    }
    if (!tags.has(want)) out.push(`No tag "${raw}" — matched ${matched.join(', ')}.`);
    for (const tag of matched) for (const name of tags.get(tag)!) hit.add(name);
  }
  const shown = rows.filter(r => hit.has(r.name));
  const usedTags = [...new Set(shown.flatMap(r => r.tags ?? []))].filter(t => meanings[t]).sort();
  return [
    ...out,
    ...(usedTags.length ? ['', 'Tags:', ...usedTags.map(t => `  ${t}: ${meanings[t]}`)] : []),
    '',
    shown.length ? `${shown.length} skill(s):` : 'No skills.',
    ...shown.map(describe),
  ].join('\n');
}

/** Skills whose name or description holds any of `query`'s words, most words matched first. */
export function searchSkills(rows: SkillRow[], query: string): string {
  const words = query.toLowerCase().split(/[^a-z0-9]+/).filter(w => w.length > 1);
  const scored = rows
    .map(row => {
      const text = `${row.name} ${row.description} ${(row.tags ?? []).join(' ')}`.toLowerCase();
      return { row, score: words.filter(w => text.includes(w)).length };
    })
    .filter(s => s.score > 0)
    .sort((a, b) => b.score - a.score || a.row.name.localeCompare(b.row.name));
  if (scored.length === 0) return `No skill matches "${query}". Every description: {"page":"skills","all":true}.`;
  return [`${scored.length} skill(s) match "${query}":`, ...scored.map(s => describe(s.row))].join('\n');
}

/** How to tag. Caveman, per the prompts rule. Grew from the `qgpo4c8` prompt and the user's review
 *  of its first answers in `q0a6v21`. */
const TAG_RULES = [
  'Job: tag skills. Worker later see only tag list + skill names, never description. Worker pick tag when its work need it. Bad tag = skill never found.',
  'Rules:',
  '- Tag = work worker doing when skill help: "make-chart", "call-claude-api". Not what skill is, not who made it.',
  '- Tag = word worker think of BEFORE knowing skill exist.',
  '- One tag = one kind of work. Skills under one tag do same job. Different job = different tag.',
  '- One file type, make and edit both = one tag ("pdf-file"), not two.',
  '- 1-2 tags per skill. Fewer better.',
  '- Reuse existing tag when meaning fit. New tag: lowercase, 1-3 words, dash between, meaning max 12 words.',
  '- "Use when X" / trigger list in description = best source. Each trigger covered by some tag.',
  '- "Do NOT use for X" = never tag X.',
  '- Description thin = read SKILL.md.',
  '- Existing tag wrong? Re-tag its skills in same write.',
];

/** The tagging worker's view: rules, tags in use, every untagged skill, and the one write. */
export function untaggedSkills(rows: SkillRow[], meanings: Record<string, string>): string {
  const todo = rows.filter(r => !r.tags);
  if (todo.length === 0) return 'No untagged skills.';
  const used = byTag(rows.filter(r => r.tags));
  return [
    ...TAG_RULES,
    '',
    'Tags in use:',
    ...(used.size ? [...used].map(([tag, names]) => `  ${tag}: ${meanings[tag] ?? '?'} — ${names.join(', ')}`) : ['  (none yet)']),
    '',
    `${todo.length} untagged skill(s):`,
    ...todo.map(describe),
    '',
    'Write every one in ONE call:',
    `  guide step '{"page":"skills","tagged":{"<skill name>":{"tags":["<tag>"]}},"meanings":{"<new tag>":"<meaning>"}}'`,
  ].join('\n');
}

/** The task a catalog sync files when skills are untagged and no tagging task is open. */
export function taggingTask(count: number): { title: string; summary: string; verify: string } {
  return {
    title: `Tag ${count} new or changed skill(s) so lanes find them`,
    summary: [
      'Lanes see skills by name only, found by tag. These skills have no tag yet, so no lane finds them.',
      '',
      `Read: \`{"page":"skills","untagged":true}\` — rules, tags in use, each skill. Read thin ones' SKILL.md. Tag all in one \`tagged\` write.`,
    ].join('\n'),
    verify: '`{"page":"skills","untagged":true}` prints `No untagged skills.`',
  };
}

export function allSkills(rows: SkillRow[]): string {
  if (rows.length === 0) return 'No skills on file.';
  return [`${rows.length} skill(s):`, ...rows.map(describe)].join('\n');
}
