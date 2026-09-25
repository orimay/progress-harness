/**
 * A WORKER CONVERSATION CARRIED ACROSS FAMILIES — Claude to opencode and back.
 *
 * USER, 2026-09-25: "if it is possible to continue Claude session from OpenCode and the other way
 * round, it must be implemented too". Neither CLI reads the other's sessions, so the conversation
 * is converted: read out of one family's native store, written into the other's, and continued
 * there with that family's own resume flag (see `worker-sessions.ts`).
 *
 * TEXT ONLY. What crosses is what was said: user and assistant text, and every tool call with its
 * result written out as assistant text. Native tool-call structures do not cross — the tool names,
 * id schemes and pairing rules differ per family, and a foreign one is rejected on resume. Thinking
 * and reasoning blocks are dropped: a Claude thinking block is signed for Claude alone.
 *
 * MEASURED 2026-09-25 (claude 2.1.282, opencode 1.18.30): a JSONL written by `claudeLines` resumed
 * with `claude -p --resume` and answered from the written turns; a session built by
 * `opencodeSession` loaded with `opencode import` and `opencode run --session` answered from its
 * turns; and importing an export with messages appended under the SAME session id extended that
 * session in place.
 */
import { randomBytes, randomUUID } from 'crypto';

/** One side of the conversation, as plain text. */
export interface Turn {
  role: 'assistant' | 'user';
  text: string;
}

/** A message as `opencode export` prints it: `info` plus its parts. */
export interface OpencodeMessage {
  info: Record<string, unknown> & { id: string; role: string };
  parts: (Record<string, unknown> & { type: string })[];
}

/** A whole session as `opencode export` prints it, and as `opencode import` reads it. */
export interface OpencodeExport {
  info: Record<string, unknown> & { id: string };
  messages: OpencodeMessage[];
}

/** A tool's output past this many characters is cut: the call and its gist cross, not the dump. */
const TOOL_OUTPUT_CAP = 8000;

function capped(text: string): string {
  if (text.length <= TOOL_OUTPUT_CAP) return text;
  return `${text.slice(0, TOOL_OUTPUT_CAP)}\n… [${text.length - TOOL_OUTPUT_CAP} more characters cut]`;
}

const toolCall = (name: string, input: unknown) => `[tool call: ${name}] ${JSON.stringify(input)}`;
const toolResult = (output: string) => `[tool result]\n${capped(output)}`;

/** Consecutive turns of one role are one turn. Empty text is dropped. */
function merged(turns: Turn[]): Turn[] {
  const out: Turn[] = [];
  for (const t of turns) {
    if (!t.text.trim()) continue;
    const last = out.at(-1);
    if (last?.role === t.role) last.text = `${last.text}\n\n${t.text}`;
    else out.push({ ...t });
  }
  return out;
}

type ClaudeBlock = Record<string, unknown> & { type: string };
interface ClaudeLine {
  type?: string;
  uuid?: string;
  isSidechain?: boolean;
  isMeta?: boolean;
  message?: { role?: string; content?: ClaudeBlock[] | string };
}

function parseLine(line: string): ClaudeLine | undefined {
  try {
    const parsed: unknown = JSON.parse(line);
    return parsed && typeof parsed === 'object' ? (parsed as ClaudeLine) : undefined;
  } catch {
    return undefined;
  }
}

function blockText(content: unknown): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return (content as ClaudeBlock[])
    .map(b => (b.type === 'text' ? String(b.text) : `[${b.type}]`))
    .join('\n');
}

/** The conversation in a Claude transcript's lines (one JSON object each). */
export function claudeTurns(lines: string[]): Turn[] {
  const turns: Turn[] = [];
  for (const line of lines) {
    const l = parseLine(line);
    if (!l || l.isSidechain || l.isMeta || (l.type !== 'user' && l.type !== 'assistant')) continue;
    const content = l.message?.content;
    if (typeof content === 'string') {
      turns.push({ role: l.type, text: content });
      continue;
    }
    for (const b of content ?? []) {
      if (b.type === 'text') turns.push({ role: l.type, text: String(b.text) });
      else if (b.type === 'tool_use')
        turns.push({ role: 'assistant', text: toolCall(String(b.name), b.input) });
      else if (b.type === 'tool_result')
        turns.push({ role: 'assistant', text: toolResult(blockText(b.content)) });
      else if (b.type === 'image') turns.push({ role: l.type, text: '[image]' });
    }
  }
  return merged(turns);
}

/** The conversation in opencode's exported messages. */
export function opencodeTurns(messages: OpencodeMessage[]): Turn[] {
  const turns: Turn[] = [];
  for (const m of messages) {
    const role = m.info.role === 'user' ? 'user' : 'assistant';
    for (const p of m.parts) {
      if (p.type === 'text') turns.push({ role, text: String(p.text) });
      else if (p.type === 'file') turns.push({ role, text: `[file: ${String(p.filename)}]` });
      else if (p.type === 'tool') {
        const state = (p.state ?? {}) as { input?: unknown; output?: unknown; error?: unknown };
        turns.push({ role: 'assistant', text: toolCall(String(p.tool), state.input ?? {}) });
        const out = state.output ?? state.error;
        if (out !== undefined)
          turns.push({
            role: 'assistant',
            text: toolResult(typeof out === 'string' ? out : JSON.stringify(out)),
          });
      }
    }
  }
  return merged(turns);
}

/**
 * Claude transcript lines carrying `turns`, to append after `existing` (the lines already in the
 * file, empty for a new one). A tool call in `existing` left without its result — the run was cut
 * off mid-tool — is answered first, or the conversation would not be accepted on resume.
 */
export function claudeLines(
  turns: Turn[],
  opts: { sessionId: string; cwd: string; existing: string[] },
): string[] {
  const parsed = opts.existing.map(parseLine);
  let parent = [...parsed].reverse().find(l => l?.uuid)?.uuid ?? null;
  const answered = new Set<string>();
  const called: string[] = [];
  for (const l of parsed)
    for (const b of Array.isArray(l?.message?.content) ? l.message.content : []) {
      if (b.type === 'tool_use') called.push(String(b.id));
      if (b.type === 'tool_result') answered.add(String(b.tool_use_id));
    }
  const out: string[] = [];
  const push = (type: 'assistant' | 'user', message: unknown) => {
    const uuid = randomUUID();
    out.push(
      JSON.stringify({
        parentUuid: parent,
        isSidechain: false,
        userType: 'external',
        cwd: opts.cwd,
        sessionId: opts.sessionId,
        version: '2.1.282',
        type,
        message,
        uuid,
        timestamp: new Date().toISOString(),
      }),
    );
    parent = uuid;
  };
  const dangling = called.filter(id => !answered.has(id));
  if (dangling.length > 0)
    push('user', {
      role: 'user',
      content: dangling.map(id => ({
        type: 'tool_result',
        tool_use_id: id,
        content: 'The run was cut off before this tool returned.',
      })),
    });
  for (const t of turns)
    push(
      t.role,
      t.role === 'user'
        ? { role: 'user', content: t.text }
        : {
            id: `msg_${randomUUID().replace(/-/g, '')}`,
            type: 'message',
            role: 'assistant',
            model: '<synthetic>',
            content: [{ type: 'text', text: t.text }],
            stop_reason: 'end_turn',
            stop_sequence: null,
            usage: { input_tokens: 0, output_tokens: 0 },
          },
    );
  return out;
}

/**
 * An opencode id, built the way opencode builds its own: 12 hex digits of the time (ms × 4096 plus
 * a counter, low 48 bits) then 14 random base62 characters. Messages must sort AFTER the ones
 * already in a session and BEFORE the ones opencode adds next, and this ordering is what does it.
 * Session ids sort newest-first, so theirs are the bitwise inverse.
 */
let idCounter = 0;
const BASE62 = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz';
export function opencodeId(prefix: 'msg' | 'prt' | 'ses'): string {
  const mask = (1n << 48n) - 1n;
  idCounter = (idCounter + 1) % 4096;
  let v = (BigInt(Date.now()) * 0x1000n + BigInt(idCounter)) & mask;
  if (prefix === 'ses') v = ~v & mask;
  const rand = [...randomBytes(14)].map(b => BASE62[b % 62]).join('');
  return `${prefix}_${v.toString(16).padStart(12, '0')}${rand}`;
}

/** opencode messages carrying `turns`, for session `sessionId`. `model` = `provider/model`. */
export function opencodeMessages(
  turns: Turn[],
  opts: { sessionId: string; cwd: string; model: string },
): OpencodeMessage[] {
  const slash = opts.model.indexOf('/');
  const providerID = slash > 0 ? opts.model.slice(0, slash) : 'opencode';
  const modelID = slash > 0 ? opts.model.slice(slash + 1) : opts.model;
  let lastUser = '';
  return turns.map(t => {
    const id = opencodeId('msg');
    const created = Date.now();
    const info =
      t.role === 'user'
        ? {
            id,
            sessionID: opts.sessionId,
            role: 'user',
            time: { created },
            agent: 'build',
            model: { providerID, modelID },
          }
        : {
            id,
            sessionID: opts.sessionId,
            role: 'assistant',
            time: { created, completed: created },
            // opencode rejects an assistant message whose parent is not a message id.
            parentID: lastUser || id,
            mode: 'build',
            agent: 'build',
            path: { cwd: opts.cwd, root: '/' },
            cost: 0,
            tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
            modelID,
            providerID,
          };
    if (t.role === 'user') lastUser = id;
    return {
      info,
      parts: [
        {
          id: opencodeId('prt'),
          sessionID: opts.sessionId,
          messageID: id,
          type: 'text',
          text: t.text,
        },
      ],
    };
  });
}

/** A new opencode session holding `turns`, ready for `opencode import`. */
export function opencodeSession(
  turns: Turn[],
  opts: { title: string; cwd: string; model: string; projectID: string },
): OpencodeExport {
  const id = opencodeId('ses');
  const now = Date.now();
  return {
    info: {
      id,
      slug: id.slice(4, 16),
      projectID: opts.projectID,
      directory: opts.cwd,
      title: opts.title,
      version: '1.18.30',
      time: { created: now, updated: now },
    },
    messages: opencodeMessages(turns, { sessionId: id, cwd: opts.cwd, model: opts.model }),
  };
}
