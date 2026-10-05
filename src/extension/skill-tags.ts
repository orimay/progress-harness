/**
 * SKILLS ARE TAGGED ONCE, AND AGAIN WHEN THEY CHANGE. Agents see skills by name only
 * (`plugins.ts`), so the brief carries a tag line and the tracker's `skills` page prints full
 * descriptions on demand. This file keeps the tags current: after a folder's skill scan
 * (`agent-extras.ts`), every skill is hashed and synced to the tracker; whatever comes back
 * untagged goes to Haiku in batches, one call per batch, and the answer is stored. Design and
 * prompt approved by the user in `qgpo4c8` (task `utix2iuuu1hbzv6mlzc3`).
 *
 * What the hash covers is what can change the tags: a skill's `SKILL.md` (references and scripts
 * are not tag input, so they never re-tag it); for a skill with no file, its description; for a
 * built-in, whose description the scan cannot read, the CLI version and its name.
 */
import { createHash, randomUUID } from 'crypto';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import type { SkillEntry } from '../shared/protocol.ts';
import { execFile } from '../shared/low-priority.ts';
import { claudeTranscriptPath } from './backends/claude.ts';
import { claudeSpawnEnv } from './plugins.ts';

export const TAG_MODEL = 'claude-haiku-4-5';
/** Skills per tagging call: ~25 skills with 3,000-char bodies is ~20K tokens of input. */
export const TAG_BATCH = 20;
const BODY_CHARS = 3000;

/** What a tagging call needs of one skill, and what the tracker stores. */
export interface TagSkill {
  name: string;
  description: string;
  location?: string;
}

const sha = (text: string) => createHash('sha256').update(text).digest('hex').slice(0, 16);

const readFile = (path?: string) => {
  try {
    return path && existsSync(path) ? readFileSync(path, 'utf8') : undefined;
  } catch {
    return undefined;
  }
};

export function skillHash(skill: TagSkill, cliVersion: string): string {
  const file = readFile(skill.location);
  if (file !== undefined) return sha(file);
  return skill.description ? sha(skill.description) : sha(`${cliVersion}\n${skill.name}`);
}

/** The skills a scan found, as tagging input. */
export function tagInput(skills: SkillEntry[]): TagSkill[] {
  return skills.map(s => ({
    name: s.name,
    description: s.description,
    ...(s.location ? { location: s.location } : {}),
  }));
}

/** The tag-building prompt from `qgpo4c8`, for a batch of skills. Caveman, per the prompts rule. */
export function tagPrompt(skills: TagSkill[], tags: Record<string, string>): string {
  const existing = Object.entries(tags)
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([tag, meaning]) => `- ${tag}: ${meaning}`);
  const input = skills.map(s => {
    const body = readFile(s.location)?.slice(0, BODY_CHARS) ?? '';
    return [
      `<skill name="${s.name}">`,
      `description: ${s.description || '(none)'}`,
      'SKILL.md:',
      body || '(empty)',
      '</skill>',
    ].join('\n');
  });
  return [
    'Job: tag skills. Worker later see only tag list + skill names, never description. Worker pick tag when its work need it. Bad tag = skill never found.',
    '',
    'Rules:',
    '- Tag = what worker DOING when skill help. Work words: "make-chart", "office-file", "call-claude-api". Not what skill is ("python-lib"), not who made it.',
    '- Tag must be word worker think of BEFORE knowing skill exist.',
    '- Reuse existing tag when meaning fit. New tag only when none fit: lowercase, 1-3 words, dash between, meaning max 12 words.',
    '- 1-3 tags per skill. Fewer better. Every skill gets at least 1 tag, even with no description: guess from name.',
    '- "Use when X" / trigger list in description = best source. Each trigger covered by some tag.',
    '- "Do NOT use for X" = never tag X.',
    '- Only user start it (slash command, user machine setup) = tag "user-only".',
    '- Same new tag for several skills in this batch = coin it once.',
    '',
    'Existing tags:',
    ...(existing.length ? existing : ['(none yet)']),
    '',
    'Skills:',
    ...input,
    '',
    'Output JSON only, every <skill> above once. Key = its name attribute EXACTLY, prefix before ":" kept:',
    '{"skills":{"<skill name>":["<tag>"]},"newTags":{"<tag>":"<meaning>"}}',
  ].join('\n');
}

/** The JSON object in a model's answer, tolerating a code fence or words around it. */
export function parseTagAnswer(text: string): {
  skills: Record<string, string[]>;
  newTags: Record<string, string>;
} {
  const json = text.slice(text.indexOf('{'), text.lastIndexOf('}') + 1);
  const parsed = JSON.parse(json) as {
    skills?: Record<string, unknown>;
    newTags?: Record<string, unknown>;
  };
  const skills: Record<string, string[]> = {};
  for (const [name, tags] of Object.entries(parsed.skills ?? {})) {
    if (Array.isArray(tags)) skills[name] = tags.map(t => String(t).trim().toLowerCase()).filter(Boolean);
  }
  const newTags = Object.fromEntries(
    Object.entries(parsed.newTags ?? {}).map(([tag, meaning]) => [tag.trim().toLowerCase(), String(meaning)]),
  );
  return { skills, newTags };
}

/** `- <name>: <description>` lines from a `skill_listing` transcript attachment, by known name. */
export function parseSkillListing(content: string, names: string[]): Record<string, string> {
  const out: Record<string, string> = {};
  const sorted = [...names].sort((a, b) => b.length - a.length);
  for (const line of content.split('\n')) {
    const name = sorted.find(n => line.startsWith(`- ${n}: `));
    if (name) out[name] = line.slice(name.length + 4).trim();
  }
  return out;
}

export interface TagDeps {
  /** One tracker `step` call in the folder's tracker; its printed output. */
  step(payload: Record<string, unknown>): Promise<string>;
  /** One tagging call: the prompt in, the model's answer out. */
  ask(prompt: string): Promise<string>;
  /** Descriptions of skills the scan has none for (built-ins), by name. */
  describe(names: string[]): Promise<Record<string, string>>;
  cliVersion: string;
  log?(line: string): void;
}

/**
 * Syncs `skills` to the tracker and tags what it answers untagged, `TAG_BATCH` per call. A batch
 * whose answer cannot be read stays untagged and is tried again on the next sync. Returns how
 * many skills were tagged.
 */
export async function tagSkills(skills: TagSkill[], deps: TagDeps): Promise<number> {
  const catalog = skills.map(s => ({
    name: s.name,
    hash: skillHash(s, deps.cliVersion),
    description: s.description,
    ...(s.location ? { location: s.location } : {}),
  }));
  const sync = JSON.parse(await deps.step({ page: 'skills', catalog })) as {
    untagged: string[];
    tags: Record<string, string>;
  };
  if (sync.untagged.length === 0) return 0;
  const todo = skills.filter(s => sync.untagged.includes(s.name));
  const blank = todo.filter(s => !s.description).map(s => s.name);
  const described = blank.length
    ? await deps.describe(blank).catch(() => ({}) as Record<string, string>)
    : {};
  // A built-in the CLI's own listing does not describe is not offered to the model at all: only the
  // user starts it, by slash command. No call needed to say so — unless the listing was not read.
  const userOnly = Object.keys(described).length ? blank.filter(name => !described[name]) : [];
  if (userOnly.length) {
    await deps.step({
      page: 'skills',
      tagged: Object.fromEntries(userOnly.map(name => [name, { tags: ['user-only'] }])),
      meanings: { 'user-only': 'only user starts it, by slash command' },
    });
  }
  const input = todo
    .filter(s => !userOnly.includes(s.name))
    .map(s => (described[s.name] ? { ...s, description: described[s.name] } : s));
  const tags = { ...sync.tags, ...(userOnly.length ? { 'user-only': 'only user starts it, by slash command' } : {}) };
  let tagged = userOnly.length;
  for (let i = 0; i < input.length; i += TAG_BATCH) {
    const batch = input.slice(i, i + TAG_BATCH);
    let answer: ReturnType<typeof parseTagAnswer>;
    try {
      answer = parseTagAnswer(await deps.ask(tagPrompt(batch, tags)));
    } catch (err) {
      deps.log?.(`skill tagging: batch of ${batch.length} failed: ${String(err)}`);
      continue;
    }
    // A key the model wrote without the skill's `prefix:` still names it, when only one skill fits.
    const tagsOf = (name: string) =>
      answer.skills[name] ??
      (batch.filter(b => b.name.split(':').pop() === name.split(':').pop()).length === 1
        ? answer.skills[name.split(':').pop()!]
        : undefined);
    const result = Object.fromEntries(
      batch
        .filter(s => tagsOf(s.name))
        .map(s => [
          s.name,
          {
            tags: tagsOf(s.name)!,
            ...(described[s.name] ? { description: described[s.name] } : {}),
          },
        ]),
    );
    Object.assign(tags, answer.newTags);
    await deps.step({
      page: 'skills',
      tagged: result,
      meanings: answer.newTags,
    });
    tagged += Object.keys(result).length;
  }
  deps.log?.(`skill tagging: ${tagged} of ${todo.length} untagged skill(s) tagged`);
  return tagged;
}

function run(
  bin: string,
  args: string[],
  opts: { cwd: string; env: Record<string, string>; stdin?: string },
): Promise<string> {
  return new Promise((done, fail) => {
    const child = execFile(
      bin,
      args,
      {
        cwd: opts.cwd,
        env: { ...process.env, ...opts.env },
        timeout: 300_000,
        maxBuffer: 16 * 1024 * 1024,
      },
      (err, out) => (err ? fail(err) : done(String(out))),
    );
    child.stdin?.end(opts.stdin ?? '');
  });
}

/** Runs in an empty folder, so no project skills or CLAUDE.md files mix in. */
async function inEmptyFolder<T>(work: (cwd: string) => Promise<T>): Promise<T> {
  const cwd = mkdtempSync(join(tmpdir(), 'ph-tags-'));
  try {
    return await work(cwd);
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
}

/** `work` on each account in turn until one answers: a capped account fails, the next may not. */
async function onAnyAccount<T>(configDirs: string[], work: (configDir: string) => Promise<T>): Promise<T> {
  let last: unknown = new Error('no claude account');
  for (const dir of configDirs) {
    try {
      return await work(dir);
    } catch (err) {
      last = err;
    }
  }
  throw last;
}

/** One Haiku call with no tools, on the first of `configDirs`' accounts that answers. */
export function haikuAsk(bin: string, configDirs: string[]): (prompt: string) => Promise<string> {
  return prompt =>
    onAnyAccount(configDirs, configDir =>
      inEmptyFolder(cwd =>
        run(
          bin,
          [
            '-p',
            '--model',
            TAG_MODEL,
            '--tools=',
            '--strict-mcp-config',
            '--disable-slash-commands',
            '--output-format',
            'text',
          ],
          {
            cwd,
            env: {
              ...claudeSpawnEnv(configDir),
              CLAUDE_CODE_DISABLE_CLAUDE_MDS: '1',
            },
            stdin: prompt,
          },
        ),
      ),
    );
}

/**
 * Built-in skill descriptions, which no file holds: one short Haiku run with the `Skill` tool and
 * the CLI's default listing, read back from its transcript's `skill_listing` attachment
 * (~9.6K input tokens, MEASURED 2026-10-05 with 25 skills).
 */
export function builtinDescriber(
  bin: string,
  configDirs: string[],
): (names: string[]) => Promise<Record<string, string>> {
  return names =>
    onAnyAccount(configDirs, configDir =>
      inEmptyFolder(async cwd => {
        const sessionId = randomUUID();
        await run(
          bin,
          [
            '-p',
            '--model',
            TAG_MODEL,
            '--tools=Skill',
            '--strict-mcp-config',
            '--session-id',
            sessionId,
            '--output-format',
            'text',
          ],
          {
            cwd,
            env: claudeSpawnEnv(configDir),
            stdin: 'Reply ok.',
          },
        );
        const transcript = readFile(claudeTranscriptPath(configDir, cwd, sessionId)) ?? '';
        for (const line of transcript.split('\n')) {
          if (!line.includes('"skill_listing"')) continue;
          const content =
            (JSON.parse(line) as { attachment?: { content?: string } }).attachment?.content ?? '';
          return parseSkillListing(content, names);
        }
        return {};
      }),
    );
}

/** `2.1.289` from `claude --version`; empty when it cannot be run. */
export function cliVersion(bin: string): Promise<string> {
  return run(bin, ['--version'], { cwd: tmpdir(), env: {} })
    .then(out => out.trim().split(/\s/)[0] ?? '')
    .catch(() => '');
}
