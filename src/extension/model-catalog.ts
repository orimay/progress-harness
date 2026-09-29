/**
 * The model catalogue: everything about WHICH models a backend offers that is pure data or pure
 * parsing, kept free of `vscode` and `child_process` so it can be tested against real CLI output.
 * `profiles.ts` owns the running of the CLIs and the settings; this file owns making sense of what
 * they print (and, for Claude Code, of what the installed CLI carries on disk — it has no model
 * listing command at all, see `claudeHelpListsModels`).
 */
import type { EffortLevel, ModelInfo } from '../shared/protocol.ts';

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

const HEADER_WORDS = /^(Model|Id|id|Name|Provider|Price|Pricing|Context|Cost|Token)\b/;
const SEPARATOR_CELL = /^:?-{3,}:?$/;

/** Parse a CLI's model listing. Handles JSON documents (`[...]`, `{"models":[...]}`, even fenced
 *  ```json blocks that span lines), markdown tables (the shape a chat reply falls into — no CLI
 *  here prints one; `claude models list` is not a command), and bare id lists. Prose is never a model: a row only counts when it actually carries a model id
 *  (backticked or `looksLikeModelId`), so "I'm", "Ready", "Custom…" sentences can't pollute the
 *  roster. */
export function parseModels(stdout: string, provider: string): ModelInfo[] {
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
    for (const rec of doc) push(recordToModel(rec, provider));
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
          push(recordToModel(item as Record<string, unknown>, provider));
        continue;
      } catch {
        /* fallback to text */
      }
    }
    if (rec) {
      push(recordToModel(rec, provider));
      continue;
    }
    // Markdown table: `| Fable 5 | `claude-fable-5` |` — pull the backticked id + label cell.
    if (line.includes('|')) {
      push(markdownRowToModel(line, provider));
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
    push(enrich({ id, contextWindow: ctx, maxOutput: maxOut }, provider));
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
function markdownRowToModel(line: string, provider: string): ModelInfo | null {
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
  return enrich({ id, label }, provider);
}

function unwrap(v: string): string {
  return v.replace(/^`(.*)`$/, '$1').trim();
}

function recordToModel(rec: Record<string, unknown>, provider: string): ModelInfo | null {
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
    provider,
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

/** `provider`: who serves a model whose id names no vendor. */
export function enrich(info: ModelInfo, provider: string): ModelInfo {
  const known = KNOWN[info.id];
  info.label ??= known?.label ?? derivedLabel(info.id);
  info.provider ??= info.id.toLowerCase().includes('claude')
    ? 'Anthropic'
    : info.id.toLowerCase().includes('grok')
      ? 'xAI'
      : info.id.toLowerCase().startsWith('gpt') || info.id.startsWith('o')
        ? 'OpenAI'
        : provider;
  // oxlint-disable-next-line typescript/prefer-nullish-coalescing -- `||` is the point here: an EMPTY string (or 0) falls back too, which `??` would keep.
  if (!info.contextWindow) info.contextWindow = known?.contextWindow;
  // oxlint-disable-next-line typescript/prefer-nullish-coalescing -- `||` is the point here: an EMPTY string (or 0) falls back too, which `??` would keep.
  if (!info.maxOutput) info.maxOutput = known?.maxOutput;
  if (info.pricing?.input == null && info.pricing?.output == null && known?.pricing)
    info.pricing = known.pricing;
  const caps = known?.capabilities ?? heuristicCaps(info.id, provider);
  info.capabilities = Array.from(new Set([...(info.capabilities ?? []), ...caps]));
  return info;
}

function heuristicCaps(id: string, provider: string): string[] {
  const s = id.toLowerCase();
  if (provider === 'Anthropic' || s.includes('claude')) {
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
export function optPriceNum(v: unknown): number | undefined {
  return typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : undefined;
}
export function num(v: unknown): number | undefined {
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
export function derivedLabel(id: string): string | undefined {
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

export function tryJson(text: string): null | Record<string, unknown> {
  try {
    const v = JSON.parse(text) as unknown;
    return v && typeof v === 'object' ? (v as Record<string, unknown>) : null;
  } catch {
    return null;
  }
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

