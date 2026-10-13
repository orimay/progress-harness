/**
 * SKILLS ARE TAGGED ONCE, AND AGAIN WHEN THEY CHANGE. Agents see skills by name only
 * (`plugins.ts`), so the brief carries a tag line and the tracker's `skills` page prints full
 * descriptions on demand. This file keeps the catalog current: after a folder's skill scan
 * (`agent-extras.ts`), every skill is hashed and synced to the tracker; whatever comes back
 * untagged is tagged by a task-lane worker, through one task the tracker files. Not a host model
 * call: the user may have no Claude, and tags decide whether a skill is ever found (`q0a6v21`).
 *
 * What the hash covers is what can change the tags: a skill's `SKILL.md` (references and scripts
 * are not tag input, so they never re-tag it); for a skill with no file, its description; for a
 * built-in, whose description the scan cannot read, the CLI version and its name.
 */
import { createHash, randomUUID } from 'crypto';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import type { LaneChain, LaneRole, Profile, SkillEntry } from '../shared/protocol.ts';
import { execFile } from '../shared/low-priority.ts';
import { claudeTranscriptPath } from './backends/claude.ts';
import { claudeSpawnEnv } from './plugins.ts';

/** One account and model the built-in describer may run as. */
export interface DescribeRun {
  configDir: string;
  model: string;
}

/** The describer runs on the task lane, whatever model it binds (user ruling, 2026-10-13). */
const DESCRIBE_LANE: LaneRole = 'task';

/** Every claude step the task lane binds, in chain order, minus switched-off steps and accounts.
 *  Empty = the task lane does not use claude, so no describer runs. */
export function describeRuns(profiles: Profile[], chains: LaneChain[], disabled: string[] = []): DescribeRun[] {
  const byName = new Map(profiles.map(p => [p.name, p]));
  const runs: DescribeRun[] = [];
  for (const step of chains.find(c => c.role === DESCRIBE_LANE)?.steps ?? []) {
    const profile = byName.get(step.profile);
    if (!profile || profile.backend !== 'claude' || step.off || disabled.includes(profile.name)) continue;
    const run = { configDir: profile.configDir ?? '', model: step.model };
    if (!runs.some(r => r.configDir === run.configDir && r.model === run.model)) runs.push(run);
  }
  return runs;
}

/** What the describer run is told: copy listing lines for `names`, nothing else. */
export function describePrompt(names: string[]): string {
  return [
    'Skill listing in your context. Copy lines for these skills only:',
    ...names.map(n => `- ${n}`),
    '',
    'Output: one line per skill, exact shape `- <name>: <description>`.',
    'Description = text listing gives, word for word. No rewrite, no guess.',
    'Skill not in listing = skip it. No other text, no code fence, no tool call.',
  ].join('\n');
}

/** What the tracker stores of one skill. */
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
  /** Descriptions of skills the scan has none for (claude built-ins), by name. Absent without claude. */
  describe?(names: string[]): Promise<Record<string, string>>;
  cliVersion: string;
  log?(line: string): void;
}

/**
 * Syncs `skills` to the tracker, fills built-in descriptions, and has the tracker file one tagging
 * task when skills are untagged (none while one is open). Tagging is a task-lane worker's job, so it
 * runs on whatever backend the user has. Returns that task's short id, or null.
 */
export async function syncSkillCatalog(skills: TagSkill[], deps: TagDeps): Promise<string | null> {
  const catalog = skills.map(s => ({
    name: s.name,
    hash: skillHash(s, deps.cliVersion),
    description: s.description,
    ...(s.location ? { location: s.location } : {}),
  }));
  const sync = JSON.parse(await deps.step({ page: 'skills', catalog })) as { untagged: string[] };
  const blank = skills.filter(s => sync.untagged.includes(s.name) && !s.description).map(s => s.name);
  const described: Record<string, string> =
    blank.length && deps.describe ? await deps.describe(blank).catch(() => ({})) : {};
  // A built-in the CLI's own listing does not describe is never offered to the model: only the user
  // starts it, by slash command. Stored with no tags, so no lane read shows it — unless the listing
  // was not read at all.
  if (Object.keys(described).length) {
    await deps.step({
      page: 'skills',
      tagged: Object.fromEntries(
        blank.map(name => [name, described[name] ? { description: described[name] } : { tags: [] }]),
      ),
    });
  }
  const { task } = JSON.parse(await deps.step({ page: 'skills', fileTagTask: true })) as { task: string | null };
  if (task) deps.log?.(`skill tagging: ${sync.untagged.length} skill(s) new or changed, tagging task ${task}`);
  return task;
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

/** `work` on each run in turn until one answers: a capped account fails, the next may not. */
async function onAnyRun<T>(runs: DescribeRun[], work: (run: DescribeRun) => Promise<T>): Promise<T> {
  let last: unknown = new Error('no claude account');
  for (const r of runs) {
    try {
      return await work(r);
    } catch (err) {
      last = err;
    }
  }
  throw last;
}

/**
 * Built-in skill descriptions, which no file holds: one short run with the `Skill` tool and
 * the CLI's default listing, read back from its transcript's `skill_listing` attachment, else from
 * the model's copy of those lines (~9.6K input tokens, MEASURED 2026-10-05 with 25 skills).
 */
export function builtinDescriber(
  bin: string,
  runs: DescribeRun[],
): (names: string[]) => Promise<Record<string, string>> {
  return names =>
    onAnyRun(runs, ({ configDir, model }) =>
      inEmptyFolder(async cwd => {
        const sessionId = randomUUID();
        const reply = await run(
          bin,
          [
            '-p',
            '--model',
            model,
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
            stdin: describePrompt(names),
          },
        );
        // The CLI's own listing is exact; the model's copy of it stands in when the transcript lacks it.
        const transcript = readFile(claudeTranscriptPath(configDir, cwd, sessionId)) ?? '';
        for (const line of transcript.split('\n')) {
          if (!line.includes('"skill_listing"')) continue;
          const content =
            (JSON.parse(line) as { attachment?: { content?: string } }).attachment?.content ?? '';
          return parseSkillListing(content, names);
        }
        return parseSkillListing(reply, names);
      }),
    );
}

/** `2.1.289` from `claude --version`; empty when it cannot be run. */
export function cliVersion(bin: string): Promise<string> {
  return run(bin, ['--version'], { cwd: tmpdir(), env: {} })
    .then(out => out.trim().split(/\s/)[0] ?? '')
    .catch(() => '');
}
