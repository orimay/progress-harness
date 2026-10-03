/** Which models the installed claude CLI offers, and the effort levels each takes. */
import { execFile, spawn } from '../../shared/low-priority.ts';
import { createReadStream, readFileSync, realpathSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import type { EffortLevel, ModelInfo } from '../../shared/protocol.ts';
import type { Roster } from './types.ts';
import {
  enrich,
  normalizeModelId,
  parseModels,
  tryJson,
  withEffortLevels,
} from '../model-catalog.ts';

const execFileAsync = promisify(execFile);

const MODEL_TIMEOUT_MS = 8_000;

/** The roster, with the effort levels the CLI reports stamped on. Effort support comes from a
 *  separate probe, so both run at once. */
export async function discoverClaudeModels(exe: string): Promise<Roster> {
  const [roster, effort] = await Promise.all([
    probeClaudeModels(exe).catch(() => ({ models: [], note: '' })),
    probeClaudeEffortLevels(exe),
  ]);
  return { ...roster, models: withEffortLevels(roster.models, effort) };
}

/**
 * The Claude roster, read from the installed CLI.
 *
 * Claude Code has NO model listing command (2.1.220 here): `claude models list` is not a command,
 * it is read as a PROMPT and starts a real session — measured on this machine 2026-09-15 it ran
 * 21.3s and exited 1 with `Prompt is too long`, i.e. it blew past MODEL_TIMEOUT_MS and dropped the
 * picker into an empty roster every single time. So the listing commands are only attempted
 * when `--help` actually advertises them, and the roster otherwise comes off the installed CLI
 * itself: the model options this account has cached in `~/.claude.json` (labels, descriptions and
 * the CLI's own disabled reasons) plus every model id the binary carries. Both move when the CLI
 * or the account moves, which is the whole point — nothing here is hand-typed.
 */
async function probeClaudeModels(exe: string): Promise<Roster> {
  if (await claudeListsModels(exe)) {
    // `claude models list --output json` (rich) and a few older shapes, done first-come.
    for (const args of [
      ['models', 'list', '--output', 'json'],
      ['models', 'list'],
      ['model', 'list'],
      ['models'],
    ]) {
      try {
        const { stdout } = await execFileAsync(exe, args, {
          timeout: MODEL_TIMEOUT_MS,
          encoding: 'utf8',
        });
        const models = parseModels(stdout, 'Anthropic');
        if (models.length) return { models, note: `Live list from claude ${args.join(' ')}` };
      } catch {
        /* try the next invocation shape */
      }
    }
  }
  const options = claudeAccountOptions();
  const binaryIds = await claudeBinaryIds(exe);
  const models = claudeRoster(options, binaryIds);
  return {
    models,
    note: `Read from the installed claude CLI — ${options.length} model option(s) this account has cached in ~/.claude.json, plus ${binaryIds.length} model id(s) carried by the binary. Claude Code has no model listing command.`,
  };
}

/** Does the installed Claude Code advertise a `models` command? Asked before ever running one,
 *  because an unrecognised claude subcommand is charged as a prompt rather than refused. */
async function claudeListsModels(exe: string): Promise<boolean> {
  try {
    const { stdout } = await execFileAsync(exe, ['--help'], {
      timeout: MODEL_TIMEOUT_MS,
      encoding: 'utf8',
    });
    return claudeHelpListsModels(stdout);
  } catch {
    return false;
  }
}

/** The model options Claude Code cached for the signed-in account (`~/.claude.json`). */
function claudeAccountOptions(): ModelInfo[] {
  try {
    return parseClaudeAccountOptions(readFileSync(join(homedir(), '.claude.json'), 'utf8'));
  } catch {
    return [];
  }
}

/** Every model id the installed claude executable itself carries. `claude` on PATH is a symlink to
 *  the versioned build, so the real file is read through `realpathSync`.
 *
 *  STREAMED, AND READ ONCE PER BUILD. It is a ~225MB Mach-O, and the roster is re-read every
 *  `MODEL_CACHE_MS` after a board post. Read whole it was ~450MB (buffer plus latin1 string)
 *  allocated synchronously on the extension host once a minute; on a machine swapping 42GB that
 *  held the host's event loop for seconds (harness.log, 2026-09-30: startup delay p99 33s). Chunks
 *  keep the heap flat and yield between reads; the ids are kept until the file itself changes. */
async function claudeBinaryIds(exe: string): Promise<string[]> {
  try {
    const file = realpathSync(exe);
    const { size, mtimeMs } = statSync(file);
    const key = `${file}:${size}:${mtimeMs}`;
    if (binaryIdsMemo?.key !== key) binaryIdsMemo = { key, ids: await scanModelIds(file) };
    return binaryIdsMemo.ids;
  } catch {
    return [];
  }
}

let binaryIdsMemo: undefined | { ids: string[]; key: string };

/** Longer than any model id, so an id cut by a chunk edge is scanned whole with the next chunk. */
const CHUNK_OVERLAP = 256;

/** `extractClaudeModelIds` over a file read in chunks: each chunk is scanned with the previous
 *  chunk's tail in front, and an id starting inside that tail is left for the next pass. */
export async function scanModelIds(file: string): Promise<string[]> {
  const raw = new Set<string>();
  let carry = '';
  const scan = (text: string, last: boolean) => {
    const cutoff = last ? text.length : text.length - CHUNK_OVERLAP;
    for (const m of text.matchAll(/claude-[a-z][a-z0-9]*-\d+(?:-\d+)*/g))
      if (m.index < cutoff) raw.add(m[0]);
    carry = text.slice(Math.max(0, cutoff));
  };
  for await (const chunk of createReadStream(file, { encoding: 'latin1', highWaterMark: 1 << 20 }))
    scan(carry + (chunk as string), false);
  scan(carry, true);
  return extractClaudeModelIds([...raw].join('\n'));
}

/**
 * Which effort levels the installed Claude Code reports FOR EACH MODEL. There is no listing
 * command, but the CLI's control protocol answers an `initialize` request with a `models` array
 * carrying `supportsEffort` / `supportedEffortLevels` — no prompt is sent, no tokens are billed,
 * and the answer lands in under a second. Stdin must stay open until the reply arrives, so this
 * runs through `spawn` rather than `execFile`, and the child is killed the moment it has answered.
 */
async function probeClaudeEffortLevels(exe: string): Promise<Map<string, EffortLevel[]>> {
  const args = [
    '-p',
    '--verbose',
    '--input-format',
    'stream-json',
    '--output-format',
    'stream-json',
  ];
  return new Promise(resolve => {
    let child: ReturnType<typeof spawn>;
    try {
      child = spawn(exe, args, { stdio: ['pipe', 'pipe', 'ignore'] });
    } catch {
      resolve(new Map());
      return;
    }
    let out = '';
    let settled = false;
    const done = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      child.kill('SIGKILL');
      resolve(parseClaudeEffortLevels(out));
    };
    const timer = setTimeout(done, MODEL_TIMEOUT_MS);
    child.stdout?.on('data', (d: Buffer) => {
      out += d.toString();
      if (out.includes('supportedEffortLevels') && out.includes('\n')) done();
    });
    child.on('error', done);
    child.on('close', done);
    child.stdin?.write(
      `${JSON.stringify({ type: 'control_request', request_id: 'ph-effort', request: { subtype: 'initialize' } })}\n`,
    );
  });
}

/**
 * Effort levels Claude Code reports PER MODEL. Claude Code has no models command, but its
 * control protocol does answer an `initialize` request with a `models` array whose rows carry
 * `supportsEffort` / `supportedEffortLevels` (Haiku, for instance, carries neither). The keys are
 * both the row's `value` and its `resolvedModel`, each also normalised, so a roster id like
 * `claude-fable-5` matches the `claude-fable-5[1m]` row and a dated id matches its alias.
 */
export function parseClaudeEffortLevels(stdout: string): Map<string, EffortLevel[]> {
  const out = new Map<string, EffortLevel[]>();
  for (const line of stdout.split(/\r?\n/)) {
    if (!line.includes('supportedEffortLevels')) continue;
    const frame = tryJson(line);
    const rows = findModelRows(frame);
    for (const row of rows) {
      const levels = Array.isArray(row.supportedEffortLevels)
        ? row.supportedEffortLevels.filter((l): l is string => typeof l === 'string' && !!l)
        : [];
      if (!levels.length || row.supportsEffort !== true) continue;
      for (const key of [row.value, row.resolvedModel]) {
        if (typeof key !== 'string' || !key || key === 'default') continue;
        out.set(key, levels);
        out.set(normalizeModelId(key), levels);
      }
    }
  }
  return out;
}

/** Depth-first hunt for the `models` array in a control-protocol frame (its nesting is the CLI's). */
function findModelRows(frame: unknown): Record<string, unknown>[] {
  if (!frame || typeof frame !== 'object') return [];
  const rec = frame as Record<string, unknown>;
  const models = rec.models;
  if (Array.isArray(models)) {
    const rows = models.filter((m): m is Record<string, unknown> => !!m && typeof m === 'object');
    if (rows.length) return rows;
  }
  for (const v of Object.values(rec)) {
    const found = findModelRows(v);
    if (found.length) return found;
  }
  return [];
}

/** Does the installed Claude Code actually HAVE a model-listing command? Claude Code 2.1.x does
 *  NOT: `claude models list` is read as a PROMPT and starts a real session (it hangs past any
 *  probe timeout and bills tokens), so the roster must never be probed without checking `--help`
 *  first. Kept as a check rather than a constant so a CLI that grows the command starts winning. */
export function claudeHelpListsModels(help: string): boolean {
  const commands = help.slice(help.search(/^Commands:/m));
  return /^\s{2,}models\b/m.test(commands);
}

const NON_MODEL_CLAUDE_FAMILIES = new Set(['code', 'desktop', 'instant']);

/** Model ids the installed Claude Code binary itself carries. Claude Code has no listing command,
 *  so this IS reading the installed CLI: the ids move when the CLI is updated, which is the whole
 *  point (a hand-typed roster is what went stale and lost Fable 5.1). */
export function extractClaudeModelIds(blob: string): string[] {
  const found = new Set<string>();
  for (const m of blob.matchAll(/claude-[a-z][a-z0-9]*-\d+(?:-\d+)*/g)) {
    const id = m[0];
    const family = id.split('-')[1];
    if (!NON_MODEL_CLAUDE_FAMILIES.has(family)) found.add(id);
  }
  // A dated id (`claude-opus-4-1-20250805`) is the same model as its undated alias; keep one row.
  const ids = [...found].filter(id => {
    const undated = id.replace(/-\d{8}$/, '');
    return undated === id || !found.has(undated);
  });
  return ids.sort((a, b) => compareVersionsDesc(a, b) || a.localeCompare(b));
}

function versionTuple(id: string): number[] {
  return (id.match(/\d+/g) ?? []).map(Number);
}

function compareVersionsDesc(a: string, b: string): number {
  const va = versionTuple(a);
  const vb = versionTuple(b);
  for (let i = 0; i < Math.max(va.length, vb.length); i++) {
    const d = (vb[i] ?? -1) - (va[i] ?? -1);
    if (d) return d;
  }
  return 0;
}

/** Model options Claude Code cached for THIS account (`~/.claude.json`). This is where the Fable
 *  family lives — including entries the CLI marks unusable, e.g. Fable 5.1 on a build too old for
 *  it, which we surface disabled with the CLI's own reason instead of hiding or faking it. */
export function parseClaudeAccountOptions(configJson: string): ModelInfo[] {
  const cfg = tryJson(configJson);
  const raw = cfg?.additionalModelOptionsCache;
  if (!Array.isArray(raw)) return [];
  const out: ModelInfo[] = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue;
    const rec = item as Record<string, unknown>;
    const id = typeof rec.value === 'string' ? rec.value.trim() : '';
    if (!id) continue;
    const label = typeof rec.label === 'string' ? rec.label.trim() : undefined;
    const note = typeof rec.description === 'string' ? rec.description.trim() : undefined;
    out.push({ ...enrich({ id, label }, 'Anthropic'), note, available: rec.disabled !== true });
  }
  return out;
}

/** The Claude roster: the account's own options first, then every model id the installed CLI
 *  carries, with anything the CLI reports as unusable sorted last (so it is visible but never the
 *  default pick). Rows are deduplicated on the NORMALIZED id, because the account options carry
 *  context-window markers the binary's ids do not (`claude-fable-5[1m]` is the account's own entry
 *  for the same model the binary calls `claude-fable-5`) — listing both would read as two models.
 *  The account's row wins, since it is the one carrying the CLI's label and description. */
export function claudeRoster(accountOptions: ModelInfo[], binaryIds: string[]): ModelInfo[] {
  const out: ModelInfo[] = [];
  const seen = new Set<string>();
  for (const m of [...accountOptions, ...binaryIds.map(id => enrich({ id }, 'Anthropic'))]) {
    const key = normalizeModelId(m.id);
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(m);
  }
  return [...out.filter(m => m.available !== false), ...out.filter(m => m.available === false)];
}
