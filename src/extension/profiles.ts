import { execFile, spawn } from 'node:child_process';
import { accessSync, constants, mkdirSync, readFileSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
/**
 * Worker-profile configuration: which engine/account each kind of work runs as, and which models
 * it offers. Everything lives in VS Code settings (`progressHarness.profiles`,
 * `laneChains`, `activeProfile`); no secrets are stored — `backend:'claude'` runs through a signed-in Claude Code
 * config directory, `backend:'opencode'` runs through the installed opencode CLI and its own auth.
 *
 * Models are profiled from the installed CLIs so the dashboard shows EVERY model the CLI offers
 * together with its capabilities and limits — never a hand-typed id. The two backends are profiled
 * very differently, because they are: `opencode models --verbose` is a real listing command, while
 * Claude Code has NO model command at all (`claude models list` is read as a prompt), so its roster
 * is read off the installed CLI itself — the account options it cached in `~/.claude.json` plus the
 * model ids the binary carries. When a CLI is missing/unreachable we surface an annotated fallback
 * roster (`source: 'fallback'`) instead of silently showing nothing. Profiling results are cached
 * for a minute and shared across concurrent snapshot builds. Parsing lives in `model-catalog.ts`.
 */
import * as vscode from 'vscode';
import type {
  DiscoveredAccount,
  EffortLevel,
  FallbackRule,
  LaneChain,
  LaneRole,
  LaneStep,
  ModelChoice,
  ModelInfo,
  Profile,
  ProfileBackend,
  RoleBinding,
  WorkerRole,
} from '../shared/protocol.ts';
import {
  type AccountScanIo,
  adoptStoredProfile,
  type ClaudeAccountDir,
  enumerateAccounts,
  scanClaudeAccountDirs,
  storedProfile,
} from './accounts.ts';
import { resolveExecutable } from './exec.ts';
import { switchedOffAt } from './session-limit.ts';
import type { ObservedIncapability } from './model-capability.ts';
import {
  claudeHelpListsModels,
  claudeRoster,
  extractClaudeModelIds,
  FALLBACK_MODELS,
  parseClaudeAccountOptions,
  parseClaudeEffortLevels,
  parseModels,
  parseOpencodeVerbose,
  withEffortLevels,
} from './model-catalog.ts';
import {
  migrateLaneChains,
  moveStep,
  readLaneChains,
  stepsFor,
  withSteps,
} from './lane-chains.ts';

const execFileAsync = promisify(execFile);

export const ALL_ROLES: WorkerRole[] = ['triage', 'task', 'validate'];

/** Back-compat default model ids (claude backend). */
export const DEFAULT_MODELS: string[] = FALLBACK_MODELS.claude.map(m => m.id);

const MODEL_TIMEOUT_MS = 8_000;
/** opencode's model listing spins up its auth/config on first run and is slow to answer on a cold
 *  cache (measured 3-11s here). 8s was killing it into the 6-model fallback every time, so the
 *  opencode probes get their own generous budget. */
const OPENCODE_PROBE_TIMEOUT_MS = 30_000;
const MODEL_CACHE_MS = 60_000;
type Discovered = Pick<ModelChoice, 'models' | 'source' | 'sourceNote'>;
/** What a probe found, and — in the user's words — WHERE it read it, so the dashboard can say which
 *  source each picker is showing instead of naming a command that may never have run. */
interface Probed {
  models: ModelInfo[];
  note: string;
}
let modelCache: null | { at: number; claude: Discovered; opencode: Discovered } = null;
let modelPromise: null | Promise<void> = null;

/** Drop the model roster cache (after the opencode binary changes, so discovery re-probes). */
export function invalidateModelCache(): void {
  modelCache = null;
}

/** Explicit path to the opencode binary, set via the dashboard's Locate picker (or settings).
 *  Empty = rely on automatic lookup (PATH + conventional install dirs). */
export function configuredOpencodeBin(): null | string {
  return (
    // oxlint-disable-next-line typescript/prefer-nullish-coalescing -- `||` is the point here: an EMPTY string (or 0) falls back too, which `??` would keep.
    vscode.workspace.getConfiguration('progressHarness').get<string>('opencodeBin')?.trim() || null
  );
}

/** Persist a user-picked opencode binary path; pass `null` to clear back to automatic lookup. */
export async function setOpencodeBin(path: null | string): Promise<void> {
  await vscode.workspace
    .getConfiguration('progressHarness')
    .update('opencodeBin', path ?? '', vscode.ConfigurationTarget.Global);
  invalidateModelCache();
}

/** Non-blocking read: the cached roster right now (or the fallback before discovery has landed). */
export function modelsFor(backend: ProfileBackend): Discovered {
  return (
    modelCache?.[backend] ?? {
      source: 'fallback',
      models: FALLBACK_MODELS[backend],
      sourceNote: fallbackNote(backend),
    }
  );
}

/** True until the FIRST discovery has landed — the pickers would still be showing the sample, so
 *  the dashboard hides them behind a disabled placeholder instead of inviting clicks on a roster
 *  that has not been profiled yet. Once any roster (live or fallback) settles this is false, and a
 *  cached roster can keep serving pickers through later background refreshes. */
export function modelsLoading(): boolean {
  return modelCache === null;
}

/** Where a fallback roster came from, in plain words for the dashboard. */
function fallbackNote(backend: ProfileBackend): string {
  return `Sample roster — ${backend} CLI not reachable yet. Allow the CLI to see the live list.`;
}

/** The moment the cached roster went stale, when a fresh discovery should run. */
function cacheStale(): boolean {
  return !modelCache || Date.now() - modelCache.at > MODEL_CACHE_MS;
}

/** Run (or join) one shared background discovery; resolves when the roster is settled. */
export function ensureModelsDiscovery(): Promise<void> {
  if (!cacheStale()) return Promise.resolve();
  // oxlint-disable-next-line typescript/prefer-nullish-coalescing -- `||` is the point here: an EMPTY string (or 0) falls back too, which `??` would keep.
  if (!modelPromise)
    modelPromise = discoverAll().finally(() => {
      modelPromise = null;
    });
  return modelPromise;
}

/** Probe every backend in parallel and record the settled roster in the shared cache. */
async function discoverAll(): Promise<void> {
  try {
    const [claude, opencode, effort] = await Promise.allSettled([
      probeClaudeModels(),
      probeOpencodeModels(),
      probeClaudeEffortLevels(),
    ]);
    // Effort support is reported separately from the roster by Claude Code, so it is stamped onto
    // whichever claude roster we ended up with (live or fallback).
    const claudeEffort = effort.status === 'fulfilled' ? effort.value : new Map<string, string[]>();
    modelCache = {
      at: Date.now(),
      claude:
        claude.status === 'fulfilled' && claude.value.models.length
          ? {
              source: 'cli',
              models: withEffortLevels(claude.value.models, claudeEffort),
              sourceNote: claude.value.note,
            }
          : {
              source: 'fallback',
              models: withEffortLevels(FALLBACK_MODELS.claude, claudeEffort),
              sourceNote: fallbackNote('claude'),
            },
      opencode:
        opencode.status === 'fulfilled' && opencode.value.models.length
          ? { source: 'cli', models: opencode.value.models, sourceNote: opencode.value.note }
          : {
              source: 'fallback',
              models: FALLBACK_MODELS.opencode,
              sourceNote: fallbackNote('opencode'),
            },
    };
  } catch {
    modelCache = {
      at: Date.now(),
      claude: {
        source: 'fallback',
        models: FALLBACK_MODELS.claude,
        sourceNote: fallbackNote('claude'),
      },
      opencode: {
        source: 'fallback',
        models: FALLBACK_MODELS.opencode,
        sourceNote: fallbackNote('opencode'),
      },
    };
  }
}

/**
 * The Claude roster, read from the installed CLI.
 *
 * Claude Code has NO model listing command (2.1.220 here): `claude models list` is not a command,
 * it is read as a PROMPT and starts a real session — measured on this machine 2026-09-15 it ran
 * 21.3s and exited 1 with `Prompt is too long`, i.e. it blew past MODEL_TIMEOUT_MS and dropped the
 * picker into the hardcoded fallback every single time. So the listing commands are only attempted
 * when `--help` actually advertises them, and the roster otherwise comes off the installed CLI
 * itself: the model options this account has cached in `~/.claude.json` (labels, descriptions and
 * the CLI's own disabled reasons) plus every model id the binary carries. Both move when the CLI
 * or the account moves, which is the whole point — nothing here is hand-typed.
 */
async function probeClaudeModels(): Promise<Probed> {
  const exe = resolveExecutable('claude');
  if (!exe) return { models: [], note: '' };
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
        const models = parseModels(stdout, 'claude');
        if (models.length) return { models, note: `Live list from claude ${args.join(' ')}` };
      } catch {
        /* try the next invocation shape */
      }
    }
  }
  const options = claudeAccountOptions();
  const binaryIds = claudeBinaryIds(exe);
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
 *  the versioned build, so the real file is read through `realpathSync` (a ~250MB Mach-O: measured
 *  ~220ms to read and scan here, well inside the discovery budget). */
function claudeBinaryIds(exe: string): string[] {
  try {
    return extractClaudeModelIds(readFileSync(realpathSync(exe), 'latin1'));
  } catch {
    return [];
  }
}

/**
 * Which effort levels the installed Claude Code reports FOR EACH MODEL. There is no listing
 * command, but the CLI's control protocol answers an `initialize` request with a `models` array
 * carrying `supportsEffort` / `supportedEffortLevels` — no prompt is sent, no tokens are billed,
 * and the answer lands in under a second. Stdin must stay open until the reply arrives, so this
 * runs through `spawn` rather than `execFile`, and the child is killed the moment it has answered.
 */
async function probeClaudeEffortLevels(): Promise<Map<string, EffortLevel[]>> {
  const exe = resolveExecutable('claude');
  if (!exe) return new Map();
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

async function probeOpencodeModels(): Promise<Probed> {
  const exe = opencodeCmd();
  if (!exe) return { models: [], note: '' };
  // `--verbose` first: it is the only shape that reports each model's own `variants` (its effort
  // levels) along with the capabilities and limits opencode knows.
  try {
    const { stdout } = await execFileAsync(exe, ['models', '--verbose'], {
      timeout: OPENCODE_PROBE_TIMEOUT_MS,
      encoding: 'utf8',
      maxBuffer: 8 * 1024 * 1024,
    });
    const models = parseOpencodeVerbose(stdout);
    if (models.length) return { models, note: 'Live list from opencode models --verbose' };
  } catch {
    /* fall through to the plainer listing shapes */
  }
  for (const args of [['models', 'list'], ['models'], ['model', 'list']]) {
    try {
      const { stdout } = await execFileAsync(exe, args, {
        timeout: OPENCODE_PROBE_TIMEOUT_MS,
        encoding: 'utf8',
      });
      const models = parseModels(stdout, 'opencode');
      if (models.length) return { models, note: `Live list from opencode ${args.join(' ')}` };
    } catch {
      /* try the next invocation shape */
    }
  }
  return { models: [], note: '' };
}

export function loadProfiles(): Profile[] {
  const cfg = vscode.workspace.getConfiguration('progressHarness');
  const raw = cfg.get<unknown>('profiles');
  const profiles = Array.isArray(raw) ? raw.filter(isProfile) : [];
  // Profiles stored in the tool-first era have no account on them. They are adopted onto their
  // CLI's default account — the one they were already running as — keeping their stored name, which
  // is the key every role binding points at. Nothing is renamed and nothing is dropped.
  const accounts = discoverAccounts();
  return profiles.map(p => adoptStoredProfile(p, accounts));
}

/**
 * WHAT THE USER WROTE, AND NOTHING ELSE.
 *
 * USER RULING, 2026-09-24: "Must be no preselected model on account, user must always pick
 * manually, then it is saved." This used to synthesise a binding for every role when none were
 * stored — the FIRST STORED PROFILE at `DEFAULT_MODELS[0]`. Measured the same day: the stored
 * profiles began with an opencode account, so all three lanes ran as opencode at `claude-fable-5`,
 * a pair nobody picked and one the account cannot even run (`judge: OC (claude-fable-5) could not
 * be run`), while `activeProfile` — the account the Profiles tab calls "default for unbound roles"
 * — was never consulted. A default that spends money on a model nobody chose is worse than a lane
 * that does not run, and an unbound lane already has a place to say so on the board.
 */
export function loadRoles(): RoleBinding[] {
  const cfg = vscode.workspace.getConfiguration('progressHarness');
  const raw = cfg.get<unknown>('roles');
  return Array.isArray(raw) ? raw.filter(isRoleBinding) : [];
}

export function activeProfile(): string {
  return vscode.workspace.getConfiguration('progressHarness').get<string>('activeProfile') ?? '';
}

export async function setActiveProfile(name: string): Promise<void> {
  await vscode.workspace
    .getConfiguration('progressHarness')
    .update('activeProfile', name, vscode.ConfigurationTarget.Global);
}

/**
 * "Use this account" — the only way a profile is created now. The webview names a DISCOVERED
 * account by id; everything persisted is derived from that account by `storedProfile`, so there is
 * no path left through which a user-typed slot name or a hand-declared backend can reach settings.
 * An unknown id is ignored rather than stored: it would be a profile bound to nothing.
 */
export async function useAccount(accountId: string): Promise<void> {
  const acc = discoverAccounts().find(a => a.id === accountId);
  if (!acc) return;
  const stored = storedProfile(acc);
  const next = loadProfiles();
  const i = next.findIndex(p => p.name === stored.name);
  if (i >= 0) next[i] = stored;
  else next.push(stored);
  await vscode.workspace
    .getConfiguration('progressHarness')
    .update('profiles', next, vscode.ConfigurationTarget.Global);
  // Make the first profile active by default.
  if (!activeProfile()) await setActiveProfile(stored.name);
}

/**
 * Delete an account, and take it out of every chain that named it.
 *
 * The old graph REFUSED this while a rule pointed at the account, because a rule naming a profile
 * that no longer exists froze the chain the first time it was walked. A chain does not have that
 * failure mode: a step is a row in a list, so removing the account removes its rows and the lane
 * simply has a shorter list. The user loses exactly what they deleted and nothing else.
 */
export async function deleteProfile(name: string): Promise<void> {
  const cfg = vscode.workspace.getConfiguration('progressHarness');
  const next = loadProfiles().filter(p => p.name !== name);
  await cfg.update('profiles', next, vscode.ConfigurationTarget.Global);
  const chains = loadLaneChains();
  if (chains.some(c => c.steps.some(st => st.profile === name))) {
    await saveLaneChains(
      chains.map(c => ({ role: c.role, steps: c.steps.filter(st => st.profile !== name) })),
    );
  }
  const disabled = loadDisabledSetting();
  if (disabled.includes(name)) {
    const rest = disabled.filter(n => n !== name);
    await saveOffSwitches(rest, offUntilFor(rest));
  }
  if (activeProfile() === name) await setActiveProfile(next[0]?.name ?? '');
}

/**
 * ── ONE ORDERED CHAIN PER LANE ──────────────────────────────────────────────────────────────────
 *
 * USER RULING, 2026-09-24: "each lane should have its own set of profile/model fallbacks … Then we
 * don't need complex fallback editor. And we can disable profiles or these rows individually, just
 * causing them to fallback rather than disappear."
 *
 * WHY THIS IS SETTINGS AND NOT A FIELD ON `Profile`: profiles are DISCOVERED, and `useAccount`
 * replaces a stored profile WHOLESALE from what the account says about itself. Anything the USER
 * decided would be overwritten the next time they pressed "use this account". So the chains live
 * beside the rest of the policy and are keyed by profile NAME.
 *
 * Two off switches, both kept — user ruling, 2026-09-22: "we need to be able to switch off the
 * whole profile, if needed, by a toggle, at any given time, then it is just skipped to a further
 * fallback." `disabledProfiles` switches an ACCOUNT off everywhere at once; `off` on a step
 * switches one ROW of one lane off. Either way the walk steps over it and carries on down the
 * chain rather than stopping. See `session-limit.ts`, and `model-refusal.ts` for the NO SILENT
 * FALLBACK ruling all of this answers to: every stand-in that runs is announced.
 *
 * NOTHING HERE WRITES AN INCOMPLETE STEP. A row the user is still filling in is a draft in the
 * webview, and reaches settings only once it names both an account and a model — user ruling,
 * 2026-09-24: "Must be no preselected model on account, user must always pick manually, then it is
 * saved." A write that would store a modelless step is ignored, because `readLaneChains` would drop
 * it on the next read anyway and the row would vanish under the user's hands.
 */
function isFallbackRule(v: unknown): v is FallbackRule {
  const r = v as FallbackRule;
  return (
    !!r &&
    typeof r.from === 'string' &&
    r.from !== '' &&
    typeof r.to === 'string' &&
    r.to !== '' &&
    (r.fromModel === undefined || typeof r.fromModel === 'string') &&
    (r.toModel === undefined || typeof r.toModel === 'string') &&
    (r.effort === undefined || (typeof r.effort === 'string' && r.effort !== ''))
  );
}

/** The retired `progressHarness.fallbacks` graph. Read by the migration and by nothing else. */
function legacyFallbacks(): FallbackRule[] {
  const raw = vscode.workspace.getConfiguration('progressHarness').get<unknown>('fallbacks');
  return Array.isArray(raw) ? raw.filter(isFallbackRule) : [];
}

/** What the old `roles` + `fallbacks` pair means as chains, computed fresh. */
function migratedChains(): LaneChain[] {
  return migrateLaneChains({
    roles: loadRoles(),
    fallbacks: legacyFallbacks(),
    profiles: loadProfiles(),
    allRoles: ALL_ROLES,
    defaultModel: DEFAULT_MODELS[0],
  });
}

/**
 * THE CHAINS, whether or not the migration has been written yet.
 *
 * `laneChains` unset is not the same as `laneChains: []` — the first is a user who has never had
 * this setting, the second is a user who emptied every lane. Only the unset case migrates, and it
 * migrates ON EVERY READ until `migrateLaneChainsOnce` lands the write, so the harness behaves
 * correctly from the first spawn of the session rather than from whenever that write settles.
 */
export function loadLaneChains(): LaneChain[] {
  const cfg = vscode.workspace.getConfiguration('progressHarness');
  const set = cfg.inspect<unknown>('laneChains');
  const stored =
    set?.workspaceFolderValue ?? set?.workspaceValue ?? set?.globalValue ?? undefined;
  if (stored === undefined) return migratedChains();
  return readLaneChains(stored);
}

/** Write the migration once, at activation. Leaves `roles` and `fallbacks` exactly where they are:
 *  a chain that migrated wrong can then be compared against what it came from. */
export async function migrateLaneChainsOnce(): Promise<void> {
  const cfg = vscode.workspace.getConfiguration('progressHarness');
  const set = cfg.inspect<unknown>('laneChains');
  if (
    set?.workspaceFolderValue !== undefined ||
    set?.workspaceValue !== undefined ||
    set?.globalValue !== undefined
  )
    return;
  await saveLaneChains(migratedChains());
}

async function saveLaneChains(next: LaneChain[]): Promise<void> {
  await vscode.workspace
    .getConfiguration('progressHarness')
    .update('laneChains', next, vscode.ConfigurationTarget.Global);
}

/**
 * Set one step of one lane. Fields left out keep what the step already had, so the off switch and
 * the effort picker each send only what they changed.
 *
 * `index === steps.length` APPENDS — that is how a lane's new bottom row is born, and it is the
 * only index past the end this accepts. Anything further is a stale click from a chain that has
 * since been reordered, and is dropped rather than silently appended somewhere else.
 */
export async function setLaneStep(opts: {
  role: LaneRole;
  index: number;
  profile?: string;
  model?: string;
  effort?: EffortLevel;
  off?: boolean;
}): Promise<void> {
  const chains = loadLaneChains();
  const steps = [...stepsFor(chains, opts.role)];
  if (opts.index < 0 || opts.index > steps.length) return;
  const prev = steps[opts.index];
  const next: LaneStep = {
    profile: opts.profile ?? prev?.profile ?? '',
    // A NEW ACCOUNT CARRIES NO MODEL OVER: the rosters are disjoint per backend and even within one
    // the previous id may be one this account cannot run.
    model: opts.model ?? (opts.profile && opts.profile !== prev?.profile ? '' : (prev?.model ?? '')),
    ...(opts.effort ?? prev?.effort ? { effort: (opts.effort ?? prev?.effort) as EffortLevel } : {}),
    ...(opts.off ?? prev?.off ? { off: true } : {}),
  };
  if (!next.profile || !next.model) return;
  steps[opts.index] = next;
  await saveLaneChains(withSteps(chains, opts.role, steps));
}

/** Drop one row. An index the chain does not have leaves it untouched. */
export async function removeLaneStep(role: LaneRole, index: number): Promise<void> {
  const chains = loadLaneChains();
  const steps = stepsFor(chains, role);
  if (index < 0 || index >= steps.length) return;
  await saveLaneChains(
    withSteps(
      chains,
      role,
      steps.filter((_, i) => i !== index),
    ),
  );
}

/** Reorder one lane — which row runs first is the whole point of the chain being a list. */
export async function moveLaneStep(role: LaneRole, from: number, to: number): Promise<void> {
  const chains = loadLaneChains();
  await saveLaneChains(withSteps(chains, role, moveStep(stepsFor(chains, role), from, to)));
}

/** Every name in `disabledProfiles`, whether or not its time box has run out. */
function loadDisabledSetting(): string[] {
  const raw = vscode.workspace
    .getConfiguration('progressHarness')
    .get<unknown>('disabledProfiles');
  return Array.isArray(raw)
    ? raw.filter((v): v is string => typeof v === 'string' && v !== '')
    : [];
}

/** `progressHarness.profileOffUntil` as epoch ms — when each time-boxed switch ends. Stored as ISO
 *  instants so a person reading settings can see the time; an unparseable one is ignored, which
 *  leaves that account off until switched back, the safe side of a typo. */
export function loadProfileOffUntil(): Record<string, number> {
  const raw = vscode.workspace
    .getConfiguration('progressHarness')
    .get<unknown>('profileOffUntil');
  if (!raw || typeof raw !== 'object') return {};
  const out: Record<string, number> = {};
  for (const [name, at] of Object.entries(raw)) {
    const ms = typeof at === 'string' ? Date.parse(at) : Number.NaN;
    if (!Number.isNaN(ms)) out[name] = ms;
  }
  return out;
}

/** The accounts switched OFF right now. Empty — the default — means every configured account may
 *  run. A listed one is skipped wherever a chain reaches it, and the walk keeps going. One whose
 *  `profileOffUntil` instant has passed is on again — see `switchedOffAt`. */
export function loadDisabledProfiles(now = Date.now()): string[] {
  return switchedOffAt(loadDisabledSetting(), loadProfileOffUntil(), now);
}

/** Switch an account on or off. Switching OFF leaves every step naming it exactly where it is, on
 *  purpose: the chains are the user's map of what should happen, and a toggle is a thing you flick
 *  back. The panel draws it struck through, and the walk steps over it. `until` (epoch ms) makes
 *  the switch time-boxed: the account comes back on by itself at that instant. */
export async function setProfileEnabled(
  profile: string,
  enabled: boolean,
  until?: number,
): Promise<void> {
  const next = loadDisabledProfiles().filter(n => n !== profile);
  if (!enabled) next.push(profile);
  const offUntil = offUntilFor(next);
  if (!enabled && until !== undefined) offUntil[profile] = new Date(until).toISOString();
  await saveOffSwitches(next, offUntil);
}

/** Drop the switches whose time box has run out, so settings say what the walk already does. */
export async function pruneExpiredOffSwitches(now = Date.now()): Promise<void> {
  const live = loadDisabledProfiles(now);
  if (live.length === loadDisabledSetting().length) return;
  await saveOffSwitches(live, offUntilFor(live));
}

/** The stored end instants of the named switches, as written — every other entry is dropped. */
function offUntilFor(names: string[]): Record<string, string> {
  const until = loadProfileOffUntil();
  return Object.fromEntries(
    names.filter(n => until[n] !== undefined).map(n => [n, new Date(until[n]).toISOString()]),
  );
}

async function saveOffSwitches(disabled: string[], offUntil: Record<string, string>): Promise<void> {
  const cfg = vscode.workspace.getConfiguration('progressHarness');
  await cfg.update('disabledProfiles', disabled, vscode.ConfigurationTarget.Global);
  await cfg.update(
    'profileOffUntil',
    Object.keys(offUntil).length ? offUntil : undefined,
    vscode.ConfigurationTarget.Global,
  );
}

/**
 * WHAT A MODEL DENIED BEING ABLE TO DO, remembered across window reloads — user ruling,
 * 2026-09-22: "if model says its incapable, remember."
 *
 * Settings and not module state, because the alternative is re-buying the same dead run every time
 * the editor restarts. Written by the HOST rather than by hand, and the panel is where it is read
 * and forgotten; the key exists so a person can see (and clear) what their harness has concluded
 * about their models.
 */
export function loadObservedIncapable(): ObservedIncapability[] {
  const raw = vscode.workspace
    .getConfiguration('progressHarness')
    .get<unknown>('observedIncapable');
  return Array.isArray(raw) ? raw.filter(isObserved) : [];
}

function isObserved(v: unknown): v is ObservedIncapability {
  const o = v as ObservedIncapability;
  return (
    !!o &&
    typeof o.profile === 'string' &&
    o.profile !== '' &&
    typeof o.model === 'string' &&
    o.model !== '' &&
    o.capability === 'vision' &&
    typeof o.at === 'string'
  );
}

export async function saveObservedIncapable(next: ObservedIncapability[]): Promise<void> {
  await vscode.workspace
    .getConfiguration('progressHarness')
    .update('observedIncapable', next, vscode.ConfigurationTarget.Global);
}

/** The CLI name this machine runs opencode as. Honors an explicit `opencodeBin` setting (picked via
 *  the dashboard's Locate action); otherwise auto-looks up PATH and conventional install dirs. */
export function opencodeCmd(): null | string {
  try {
    const configured = configuredOpencodeBin();
    if (configured) {
      try {
        accessSync(configured, constants.X_OK);
        return configured;
      } catch {
        /* configured path vanished — fall back to automatic lookup */
      }
    }
    const exe = resolveExecutable('opencode');
    return exe ?? null;
  } catch {
    return null;
  }
}

/** Where the extension keeps the EXTRA Claude accounts it made: one config directory per account.
 *  The default account is not in here — it lives in the CLI's own `~/.claude` and `~/.claude.json`,
 *  and is never touched. */
export function claudeAccountsRoot(): string {
  return join(homedir(), '.claude-accounts');
}

/** Additional Claude accounts, one per config directory under `~/.claude-accounts`. The scan
 *  itself is `scanClaudeAccountDirs`, kept free of `vscode` so it can be asserted on directly. */
export function claudeConfigDirAccounts(): ClaudeAccountDir[] {
  return scanClaudeAccountDirs(claudeAccountsRoot());
}

/** Make the config directory for a new Claude account and hand back its path. Creating the
 *  directory is the whole of the host's part: the SIGN-IN is interactive and only the user can do
 *  it, which is why the caller opens a terminal in it rather than running anything here. An
 *  existing directory is returned as-is so pressing the button twice re-opens the same account
 *  instead of making `work-2`. */
export function createClaudeAccountDir(name: string): string {
  const dir = join(claudeAccountsRoot(), accountDirName(name));
  mkdirSync(dir, { recursive: true });
  return dir;
}

/** A typed account name reduced to something safe to be a directory name, and never empty — it is
 *  also the account's stable profile key (`claude:<name>`), so it must not carry separators. */
export function accountDirName(name: string): string {
  return (
    name
      .trim()
      .toLowerCase()
      .replace(/[^a-z0-9._-]+/g, '-')
      .replace(/^[-.]+|[-.]+$/g, '')
      .slice(0, 40) || 'account'
  );
}

/**
 * The account the claude CLI is signed in as RIGHT NOW, read from `~/.claude.json`'s `oauthAccount`
 * — the same identity `claude auth status` prints. Read from the file rather than by running the
 * CLI because a snapshot is built on every tracker write and must not spawn a process to paint a
 * label. Returns null when signed out.
 */
export function claudeSignIn(): null | { email?: string; org?: string } {
  const d = readJson<{ oauthAccount?: { emailAddress?: string; organizationName?: string } }>(
    join(homedir(), '.claude.json'),
  );
  const acc = d?.oauthAccount;
  if (!acc) return null;
  return { email: acc.emailAddress, org: acc.organizationName };
}

/**
 * The providers opencode holds credentials for — the KEYS of its `auth.json`, never the values
 * (each value is a live API key). This is as close to an "account" as opencode gets: its auth store
 * has no user identity in it at all, which is why the panel shows opencode as a single sign-in row
 * that says so.
 */
export function opencodeProviders(): string[] {
  const d = readJson<Record<string, unknown>>(
    join(homedir(), '.local', 'share', 'opencode', 'auth.json'),
  );
  return d ? Object.keys(d) : [];
}

/** How `enumerateAccounts` looks at THIS machine. */
export function fsAccountIo(): AccountScanIo {
  return {
    detected: backend =>
      backend === 'opencode' ? opencodeCmd() !== null : resolveExecutable('claude') !== null,
    claudeSignIn,
    claudeConfigDirs: claudeConfigDirAccounts,
    opencodeProviders,
  };
}

/** Every account this machine can run workers as, in panel order. */
export function discoverAccounts(): DiscoveredAccount[] {
  return enumerateAccounts(fsAccountIo());
}

function readJson<T>(file: string): null | T {
  try {
    return JSON.parse(readFileSync(file, 'utf8')) as T;
  } catch {
    return null;
  }
}

function isProfile(v: unknown): v is Profile {
  const p = v as Profile;
  return !!p && typeof p.name === 'string' && (p.backend === 'claude' || p.backend === 'opencode');
}

function isRoleBinding(v: unknown): v is RoleBinding {
  const r = v as RoleBinding;
  return (
    !!r &&
    typeof r.profile === 'string' &&
    (r.role === 'triage' || r.role === 'task' || r.role === 'validate') &&
    (r.model === undefined || typeof r.model === 'string') &&
    // Effort level names are the backend's own (claude `--effort`, opencode `--variant`), so the
    // only thing to check is that a stored one is a non-empty string.
    (r.effort === undefined || (typeof r.effort === 'string' && r.effort !== ''))
  );
}
