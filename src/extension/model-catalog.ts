/**
 * The model catalogue: everything about WHICH models a backend offers that is pure data or pure
 * parsing, kept free of `vscode` and `child_process` so it can be tested against real CLI output.
 * `profiles.ts` owns the running of the CLIs and the settings; this file owns making sense of what
 * they print (and, for Claude Code, of what the installed CLI carries on disk — it has no model
 * listing command at all, see `claudeHelpListsModels`).
 */
import type { EffortLevel, ModelInfo, ProfileBackend } from '../shared/protocol.ts';

/** Curated known specs for the models our user-base hits most — used to annotate CLI rows that
 *  report only an id, and to enrich the fallback roster. Confidence matters: only specs we're
 *  sure of are listed; everything else is left undefined and simply not shown. */
const KNOWN: Record<
  string,
  {
    label?: string;
    contextWindow?: number;
    maxOutput?: number;
    pricing?: { input: number; output: number };
    capabilities?: string[];
  }
> = {
  'claude-fable-5': {
    label: 'Fable 5',
    contextWindow: 200_000,
    maxOutput: 64_000,
    pricing: { input: 5, output: 25 },
    capabilities: ['tool use', 'vision', 'extended thinking', 'computer use'],
  },
  'claude-opus-5': {
    label: 'Claude Opus 5',
    contextWindow: 200_000,
    maxOutput: 64_000,
    pricing: { input: 8, output: 40 },
    capabilities: ['tool use', 'vision', 'extended thinking', 'computer use'],
  },
  'claude-sonnet-5': {
    label: 'Claude Sonnet 5',
    contextWindow: 200_000,
    maxOutput: 64_000,
    pricing: { input: 3, output: 15 },
    capabilities: ['tool use', 'vision', 'extended thinking', 'computer use'],
  },
  'claude-haiku-4-5-20251001': {
    label: 'Claude Haiku 4.5',
    contextWindow: 200_000,
    maxOutput: 64_000,
    pricing: { input: 0.8, output: 4 },
    capabilities: ['tool use', 'vision', 'extended thinking'],
  },
  'claude-opus-4-6': {
    label: 'Claude Opus 4.6',
    contextWindow: 200_000,
    maxOutput: 64_000,
    pricing: { input: 8, output: 40 },
    capabilities: ['tool use', 'vision', 'extended thinking', 'computer use'],
  },
  'claude-opus-4-5': {
    label: 'Claude Opus 4.5',
    contextWindow: 200_000,
    maxOutput: 64_000,
    pricing: { input: 5, output: 25 },
    capabilities: ['tool use', 'vision', 'extended thinking', 'computer use'],
  },
  'claude-sonnet-4-6': {
    label: 'Claude Sonnet 4.6',
    contextWindow: 200_000,
    maxOutput: 64_000,
    pricing: { input: 3, output: 15 },
    capabilities: ['tool use', 'vision', 'extended thinking', 'computer use'],
  },
  'claude-sonnet-4-5': {
    label: 'Claude Sonnet 4.5',
    contextWindow: 200_000,
    maxOutput: 64_000,
    pricing: { input: 3, output: 15 },
    capabilities: ['tool use', 'vision', 'extended thinking', 'computer use'],
  },
  'claude-haiku-4-6': {
    label: 'Claude Haiku 4.6',
    contextWindow: 200_000,
    maxOutput: 64_000,
    pricing: { input: 1, output: 5 },
    capabilities: ['tool use', 'vision', 'extended thinking'],
  },
  'claude-haiku-4-5': {
    label: 'Claude Haiku 4.5',
    contextWindow: 200_000,
    maxOutput: 64_000,
    pricing: { input: 0.8, output: 4 },
    capabilities: ['tool use', 'vision', 'extended thinking'],
  },
  'grok-code-fast': {
    label: 'Grok Code Fast',
    contextWindow: 256_000,
    capabilities: ['tool use', 'vision'],
  },
  'grok-code': { label: 'Grok Code', contextWindow: 256_000, capabilities: ['tool use', 'vision'] },
  'gpt-5.2': { label: 'GPT-5.2', capabilities: ['tool use', 'vision', 'extended thinking'] },
  'gpt-5.1': { label: 'GPT-5.1', capabilities: ['tool use', 'vision', 'extended thinking'] },
  'gpt-5': { label: 'GPT-5', capabilities: ['tool use', 'vision', 'extended thinking'] },
  'o4-mini': { label: 'OpenAI o4-mini', capabilities: ['tool use', 'extended thinking'] },
  'o3': { label: 'OpenAI o3', capabilities: ['tool use', 'extended thinking'] },
  'deepseek-v3': { label: 'DeepSeek V3', capabilities: ['tool use'] },
  'qwen-coder-plus': { label: 'Qwen Coder+', capabilities: ['tool use'] },
  'gemini-2.5-pro': {
    label: 'Gemini 2.5 Pro',
    capabilities: ['tool use', 'vision', 'extended thinking'],
  },
};

/** Effort levels Claude Code reports for every model that supports them (Haiku carries none).
 *  Stamped on the FALLBACK claude roster too, so the annotated sample shows the real effort story
 *  even when the CLI was never reachable — never a roster that hides support the models have. */
const CLAUDE_FALLBACK_EFFORT: EffortLevel[] = ['low', 'medium', 'high', 'xhigh', 'max'];

/** Fallback roster used only when a CLI can't be profiled; clearly labelled `source: 'fallback'`. */
export const FALLBACK_MODELS: Record<ProfileBackend, ModelInfo[]> = {
  claude: [
    { id: 'claude-fable-5', effortLevels: CLAUDE_FALLBACK_EFFORT },
    { id: 'claude-opus-5', effortLevels: CLAUDE_FALLBACK_EFFORT },
    { id: 'claude-sonnet-5', effortLevels: CLAUDE_FALLBACK_EFFORT },
    { id: 'claude-haiku-4-5-20251001' },
    { id: 'claude-opus-4-6', effortLevels: CLAUDE_FALLBACK_EFFORT },
    { id: 'claude-sonnet-4-6', effortLevels: CLAUDE_FALLBACK_EFFORT },
  ].map(m => enrich(m, 'claude')),
  opencode: [
    'claude-sonnet-4-6',
    'claude-sonnet-4-5',
    'claude-opus-4-6',
    'grok-code-fast',
    'gpt-5.2',
    'gpt-5.1',
  ].map(id => enrich({ id }, 'opencode')),
};

const HEADER_WORDS = /^(Model|Id|id|Name|Provider|Price|Pricing|Context|Cost|Token)\b/;
const SEPARATOR_CELL = /^:?-{3,}:?$/;

/** Parse a CLI's model listing. Handles JSON documents (`[...]`, `{"models":[...]}`, even fenced
 *  ```json blocks that span lines), markdown tables (the shape a chat reply falls into — no CLI
 *  here prints one; `claude models list` is not a command), and bare id lists. Prose is never a model: a row only counts when it actually carries a model id
 *  (backticked or `looksLikeModelId`), so "I'm", "Ready", "Custom…" sentences can't pollute the
 *  roster. */
export function parseModels(stdout: string, backend: ProfileBackend): ModelInfo[] {
  const out: ModelInfo[] = [];
  const seen = new Set<string>();
  const push = (m: ModelInfo | null) => {
    if (m && !seen.has(m.id)) {
      seen.add(m.id);
      out.push(m);
    }
  };

  // 1) Whole document as JSON (single-line or multi-line `{ "models": [...] }`).
  const doc = parseModelsDocument(stdout);
  if (doc.length) {
    for (const rec of doc) push(recordToModel(rec, backend));
    return out;
  }

  // 2) Line-based shapes: single-line JSON, markdown tables, bare id lists.
  const lines = stdout
    .split(/\r?\n/)
    .map(l => l.trim())
    .filter(Boolean);
  for (const line of lines) {
    if (HEADER_WORDS.test(line)) continue;
    let rec: null | Record<string, unknown> = null;
    if (line.startsWith('{')) {
      try {
        rec = JSON.parse(line) as Record<string, unknown>;
      } catch {
        /* fallback to text */
      }
    }
    if (!rec && line.startsWith('[')) {
      try {
        for (const item of JSON.parse(line) as unknown[])
          push(recordToModel(item as Record<string, unknown>, backend));
        continue;
      } catch {
        /* fallback to text */
      }
    }
    if (rec) {
      push(recordToModel(rec, backend));
      continue;
    }
    // Markdown table: `| Fable 5 | `claude-fable-5` |` — pull the backticked id + label cell.
    if (line.includes('|')) {
      push(markdownRowToModel(line, backend));
      continue;
    }
    // Bare list: the whole line (or its leading token) is the id.
    const w = line.replace(/^[*\-+\d.\s]+/, '').trim();
    if (!w) continue;
    const tokens = w.split(/\s+/);
    const id = unwrap(tokens[0]);
    if (!looksLikeModelId(id)) continue;
    const rest = w.slice(w.indexOf(tokens[0]) + tokens[0].length);
    const ctx = firstNumberLike(rest);
    const maxOut = secondNumberLike(rest);
    push(enrich({ id, contextWindow: ctx, maxOutput: maxOut }, backend));
  }
  return out;
}

/** Try to read the whole stdout as a JSON models document: an array, or an object carrying a
 *  `models` / `data` array. Strips ```json fences and trailing prose so those CLI wrappers work. */
function parseModelsDocument(stdout: string): Record<string, unknown>[] {
  try {
    const text = stdout
      .replace(/^```(?:json)?\s*/im, '')
      .replace(/```\s*$/, '')
      .trim();
    const parsed = JSON.parse(text) as unknown;
    const arr = Array.isArray(parsed)
      ? parsed
      : ((parsed as Record<string, unknown>)?.models ?? (parsed as Record<string, unknown>)?.data);
    if (Array.isArray(arr))
      return arr.filter((x): x is Record<string, unknown> => !!x && typeof x === 'object');
  } catch {
    /* not a JSON document — fall back to line shapes */
  }
  return [];
}

/** Pull a model row out of a markdown table row: backticked id + human label cell. */
function markdownRowToModel(line: string, backend: ProfileBackend): ModelInfo | null {
  const cells = line
    .split('|')
    .map(c => c.trim())
    .filter(Boolean);
  if (!cells.length) return null;
  // Separator (`|---|---|`) and header (`| Model | ID |`) rows carry no models.
  if (cells.every(c => SEPARATOR_CELL.test(c))) return null;
  if (cells.every(c => HEADER_WORDS.test(c))) return null;

  let id: string | undefined;
  let label: string | undefined;
  for (const cell of cells) {
    const backticked = cell.match(/`([^`]+)`/);
    if (backticked) {
      id = unwrap(backticked[1]);
      continue;
    }
    const token = unwrap(cell.split(/\s+/)[0]);
    if (!id && token && looksLikeModelId(token)) id = token;
    else if (label === undefined && token && !HEADER_WORDS.test(token)) label = cell;
  }
  if (!id || !looksLikeModelId(id)) return null;
  return enrich({ id, label }, backend);
}

function unwrap(v: string): string {
  return v.replace(/^`(.*)`$/, '$1').trim();
}

function recordToModel(rec: Record<string, unknown>, backend: ProfileBackend): ModelInfo | null {
  if (!rec || typeof rec !== 'object') return null;
  const id = firstString(rec, ['id', 'model', 'name', 'model_id']);
  if (!id || !looksLikeModelId(id)) return null;
  return enrich(
    {
      id,
      label: firstString(rec, ['display_name', 'displayName', 'label', 'title']),
      provider: firstString(rec, ['provider', 'vendor', 'channel']),
      capabilities: stringList(rec, ['capabilities', 'features', 'feature']),
      contextWindow: firstNumber(rec, [
        'context_window',
        'contextWindow',
        'context_length',
        'context',
        'contextWindowTokens',
      ]),
      maxOutput: firstNumber(rec, [
        'max_output_tokens',
        'maxOutput',
        'max_tokens',
        'max_output',
        'maxOutputTokens',
      ]),
      pricing: pricingOf(rec),
    },
    backend,
  );
}

/**
 * What the CATALOG alone says this model can do — no heuristic, no guess. `undefined` means the
 * table has never heard of the id, which `model-capability` has to be able to tell apart from "the
 * table says it cannot": `heuristicCaps` answers `['tool use']` for every unknown opencode id, and
 * reading that as a denial of vision would send the whole machine down a fallback chain.
 */
export function catalogCapabilities(id: string): string[] | undefined {
  return KNOWN[id]?.capabilities;
}

export function enrich(info: ModelInfo, backend: ProfileBackend): ModelInfo {
  const known = KNOWN[info.id];
  info.label ??= known?.label ?? derivedLabel(info.id);
  info.provider ??= info.id.toLowerCase().includes('claude')
    ? 'Anthropic'
    : info.id.toLowerCase().includes('grok')
      ? 'xAI'
      : info.id.toLowerCase().startsWith('gpt') || info.id.startsWith('o')
        ? 'OpenAI'
        : backend;
  // oxlint-disable-next-line typescript/prefer-nullish-coalescing -- `||` is the point here: an EMPTY string (or 0) falls back too, which `??` would keep.
  if (!info.contextWindow) info.contextWindow = known?.contextWindow;
  // oxlint-disable-next-line typescript/prefer-nullish-coalescing -- `||` is the point here: an EMPTY string (or 0) falls back too, which `??` would keep.
  if (!info.maxOutput) info.maxOutput = known?.maxOutput;
  if (info.pricing?.input == null && info.pricing?.output == null && known?.pricing)
    info.pricing = known.pricing;
  const caps = known?.capabilities ?? heuristicCaps(info.id, backend);
  info.capabilities = Array.from(new Set([...(info.capabilities ?? []), ...caps]));
  return info;
}

function heuristicCaps(id: string, backend: ProfileBackend): string[] {
  const s = id.toLowerCase();
  if (backend === 'claude' || s.includes('claude')) {
    const caps = ['tool use', 'vision', 'extended thinking'];
    if (!s.includes('haiku')) caps.push('computer use');
    return caps;
  }
  if (s.includes('grok')) return ['tool use', 'vision'];
  if (s.includes('gpt') || s.includes('gemini')) return ['tool use', 'vision', 'extended thinking'];
  if (s.includes('o3') || s.includes('o4') || s.includes('reasoning'))
    return ['tool use', 'extended thinking'];
  return ['tool use'];
}

export function looksLikeModelId(v: string): boolean {
  if (v.length < 3 || v.length > 80) return false;
  // Real model ids are lowercase slugs — never Title-case prose ("Claude", "Ready", "Custom...",
  // "I'm") that CLI banners and markdown headers leak. `opencode models` prints PROVIDER-QUALIFIED
  // ids (`opencode/big-pickle`, `opencode-go/glm-5.3`), so the slash is part of the id: without it
  // every single row that CLI prints was rejected and the picker fell back to a hand-typed roster.
  if (!/^[a-z0-9][a-z0-9._:/-]*$/.test(v)) return false;
  if (/^(none|unknown|n\/a|model|provider)$/i.test(v)) return false;
  // A real model id carries a provider prefix, dotted/colon'd hints, or a known family prefix.
  return (
    /[._:/]/.test(v) ||
    /^(claude|grok|gpt|[2345]o|gemini|deepseek|qwen|llama|mistral|command|jamba|nemotron)/i.test(v)
  );
}

function firstString(rec: Record<string, unknown>, keys: string[]): string | undefined {
  for (const k of keys) {
    const v = rec[k];
    if (typeof v === 'string' && v.trim()) return v.trim();
  }
  return undefined;
}

function firstNumber(rec: Record<string, unknown>, keys: string[]): number | undefined {
  for (const k of keys) {
    const v = rec[k];
    if (typeof v === 'number' && Number.isFinite(v) && v > 0) return v;
    if (typeof v === 'string' && /^\d[\d,]*$/.test(v.trim())) return Number(v.replace(/,/g, ''));
  }
  return undefined;
}

function stringList(rec: Record<string, unknown>, keys: string[]): string[] | undefined {
  for (const k of keys) {
    const v = rec[k];
    if (Array.isArray(v)) {
      const out: string[] = [];
      for (const item of v) {
        if (typeof item === 'string') out.push(item);
        else if (
          item &&
          typeof item === 'object' &&
          typeof (item as Record<string, unknown>).name === 'string'
        )
          out.push((item as Record<string, unknown>).name as string);
      }
      if (out.length) return out;
    } else if (typeof v === 'string' && v.trim()) {
      return v
        .split(',')
        .map(s => s.trim())
        .filter(Boolean);
    }
  }
  return undefined;
}

function pricingOf(rec: Record<string, unknown>): undefined | { input?: number; output?: number } {
  const v = rec.pricing;
  if (!v) return undefined;
  if (typeof v === 'object') {
    const p = v as Record<string, unknown>;
    const input = optPriceNum(p.input);
    const output = optPriceNum(p.output);
    if (input != null || output != null) return { input, output };
  }
  if (typeof v === 'string') {
    const nums = (v.match(/([\d.]+)/g) ?? []).map(Number).filter(n => n > 0);
    if (nums.length) return { input: nums[0], output: nums[1] };
  }
  return undefined;
}
/** A price in USD per 1M tokens, including 0 (free models report 0/0, which the dashboard shows as
 *  "free" rather than hiding — a free model with no price reads as an unknown, not as $0). */
function optPriceNum(v: unknown): number | undefined {
  return typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : undefined;
}
function num(v: unknown): number | undefined {
  return typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : undefined;
}

/** For rendered tables: the first and second "N K / N M / NNNNNN" token runs in a row. */
function firstNumberLike(rest: string): number | undefined {
  const m = /(\d{1,3}(?:,\d{3})*|\d+(?:\.\d+)?)\s*([kKmM])\b/.exec(rest);
  return m
    ? tokensToNumber(m[1], m[2])
    : /\b(\d{3,7})\b/.exec(rest)
      ? Number(/\b(\d{3,7})\b/.exec(rest)![1])
      : undefined;
}
function secondNumberLike(rest: string): number | undefined {
  const matches = [...rest.matchAll(/(\d{1,3}(?:,\d{3})*|\d+(?:\.\d+)?)\s*([kKmM])\b/g)];
  if (matches.length > 1) return tokensToNumber(matches[1][1], matches[1][2]);
  const plain = [...rest.matchAll(/\b(\d{3,7})\b/g)];
  if (plain.length > 1) return Number(plain[1][1]);
  return undefined;
}
function tokensToNumber(digits: string, unit: string): number {
  const n = Number(digits.replace(/,/g, ''));
  return unit.toLowerCase() === 'k' ? n * 1000 : n * 1_000_000;
}

/** A human name for an id the CLI reported bare (`claude-opus-4-8` -> "Claude Opus 4.8"). Derived,
 *  never a lookup table, so a model that shipped after this file still reads like a name. */
function derivedLabel(id: string): string | undefined {
  const bare = id.slice(id.indexOf('/') + 1);
  const wide = /\[1m\]$/.test(bare);
  const m = /^claude-([a-z][a-z0-9]*)-(\d+(?:-\d+)*)/.exec(bare.replace(/\[1m\]$/, ''));
  if (!m) return undefined;
  const family = m[1];
  // Drop a trailing release date (`-20251001`): it is part of the id, not of the name.
  const version = m[2]
    .split('-')
    .filter(p => p.length < 8)
    .join('.');
  const named = `${family.charAt(0).toUpperCase()}${family.slice(1)} ${version}`;
  const label = ['haiku', 'opus', 'sonnet'].includes(family) ? `Claude ${named}` : named;
  return wide ? `${label} (1M context)` : label;
}

/** Parse `opencode models --verbose`: each model is an id line followed by a top-level JSON object
 *  carrying its real name, limits, cost and capabilities. Parsed as records rather than run through
 *  `parseModels` so the capabilities are the ones opencode reports, not guessed from the id. */
export function parseOpencodeVerbose(stdout: string): ModelInfo[] {
  const out: ModelInfo[] = [];
  const seen = new Set<string>();
  const lines = stdout.split(/\r?\n/);
  let buf: null | string[] = null;
  for (const line of lines) {
    if (buf === null) {
      if (line === '{') buf = [line];
      continue;
    }
    buf.push(line);
    if (line !== '}') continue;
    const rec = tryJson(buf.join('\n'));
    buf = null;
    const model = rec ? verboseRecordToModel(rec) : null;
    if (model && !seen.has(model.id)) {
      seen.add(model.id);
      out.push(model);
    }
  }
  return out;
}

function tryJson(text: string): null | Record<string, unknown> {
  try {
    const v = JSON.parse(text) as unknown;
    return v && typeof v === 'object' ? (v as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

function verboseRecordToModel(rec: Record<string, unknown>): ModelInfo | null {
  const id = typeof rec.id === 'string' ? rec.id : '';
  const providerID = typeof rec.providerID === 'string' ? rec.providerID : '';
  if (!id) return null;
  const full = providerID ? `${providerID}/${id}` : id;
  if (!looksLikeModelId(full)) return null;
  const limit = (rec.limit ?? {}) as Record<string, unknown>;
  const cost = (rec.cost ?? {}) as Record<string, unknown>;
  const caps = (rec.capabilities ?? {}) as Record<string, unknown>;
  const capIn = (caps.input ?? {}) as Record<string, unknown>;
  const capabilities = [
    caps.toolcall === true ? 'tool use' : '',
    capIn.image === true ? 'vision' : '',
    caps.reasoning === true ? 'extended thinking' : '',
    caps.attachment === true ? 'attachments' : '',
  ].filter(Boolean);
  const input = optPriceNum(cost.input);
  const output = optPriceNum(cost.output);
  // opencode's per-model `variants` ARE its effort levels (`--variant <name>`, "provider-specific
  // reasoning effort"): each model reports its own names, and `{}` means the model has none.
  const variants =
    rec.variants && typeof rec.variants === 'object'
      ? Object.keys(rec.variants as Record<string, unknown>)
      : [];
  return {
    id: full,
    label: typeof rec.name === 'string' && rec.name ? rec.name : derivedLabel(full),
    provider: providerID || undefined,
    capabilities: capabilities.length ? capabilities : undefined,
    contextWindow: num(limit.context),
    maxOutput: num(limit.output),
    pricing: input != null || output != null ? { input, output } : undefined,
    available: rec.status === undefined || rec.status === 'active',
    ...(variants.length ? { effortLevels: variants } : {}),
  };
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

/** `claude-fable-5[1m]` / `claude-haiku-4-5-20251001` -> the plain model id they are the same model as. */
export function normalizeModelId(id: string): string {
  return id.replace(/\[\d+m\]$/, '').replace(/-\d{8}$/, '');
}

/** Stamp each model with the effort levels the CLI reported for it; models it said nothing about
 *  keep none, which is what makes the dashboard hide the selector instead of guessing. */
export function withEffortLevels(
  models: ModelInfo[],
  levels: Map<string, EffortLevel[]>,
): ModelInfo[] {
  if (!levels.size) return models;
  return models.map(m => {
    const found = m.effortLevels ?? levels.get(m.id) ?? levels.get(normalizeModelId(m.id));
    return found?.length ? { ...m, effortLevels: found } : m;
  });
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
    out.push({ ...enrich({ id, label }, 'claude'), note, available: rec.disabled !== true });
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
  for (const m of [...accountOptions, ...binaryIds.map(id => enrich({ id }, 'claude'))]) {
    const key = normalizeModelId(m.id);
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(m);
  }
  return [...out.filter(m => m.available !== false), ...out.filter(m => m.available === false)];
}
