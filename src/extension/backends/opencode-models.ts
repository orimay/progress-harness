/** Which models the installed opencode CLI offers. */
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import type { ModelInfo } from '../../shared/protocol.ts';
import {
  derivedLabel,
  enrich,
  looksLikeModelId,
  num,
  optPriceNum,
  parseModels,
  tryJson,
} from '../model-catalog.ts';
import type { Roster } from './types.ts';

const execFileAsync = promisify(execFile);

/** opencode's model listing spins up its auth/config on first run and is slow to answer on a cold
 *  cache, so its probes get a generous budget. */
const OPENCODE_PROBE_TIMEOUT_MS = 30_000;

export const OPENCODE_FALLBACK_MODELS: ModelInfo[] = [
  'claude-sonnet-4-6',
  'claude-sonnet-4-5',
  'claude-opus-4-6',
  'grok-code-fast',
  'gpt-5.2',
  'gpt-5.1',
].map(id => enrich({ id }, 'opencode'));

export async function discoverOpencodeModels(exe: string): Promise<Roster> {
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
