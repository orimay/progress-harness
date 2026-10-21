import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

/**
 * `scripts/usage.py --sources` counts end-rules re-sends: the turn after a `guide step` complete
 * call was refused for end rules. A session that only reads the script sees the refusal phrase in
 * its tool output too, and must not count.
 */
const script = join(import.meta.dirname, '../../scripts/usage.py');
const PHRASE = 'NOT complete yet — user end rules first.';

type Call = { name: string; input: Record<string, string> };

/** Re-sends usage.py reports for one harness session: each call returns PHRASE, then one more turn. */
function resends(calls: Call[]): number {
  const home = mkdtempSync(join(tmpdir(), 'usage-'));
  const dir = join(home, '.claude-accounts/personal/projects/-Users-x-Projects-private-demo');
  mkdirSync(dir, { recursive: true });
  const ts = new Date(Date.now() - 60_000).toISOString(); // the window ends at whole seconds
  const usage = { input_tokens: 10, output_tokens: 20, cache_read_input_tokens: 100 };
  const lines: object[] = [
    { type: 'user', timestamp: ts, message: { content: '[progress-guide harness brief]\nTASK worker: (task:abc)' } },
  ];
  calls.forEach((c, i) => {
    lines.push({
      type: 'assistant', timestamp: ts,
      message: { id: `m${i}`, model: 'claude-opus-5-5', usage, content: [{ type: 'tool_use', id: `u${i}`, ...c }] },
    });
    lines.push({
      type: 'user', timestamp: ts,
      message: { content: [{ type: 'tool_result', tool_use_id: `u${i}`, content: `x = "${PHRASE}"` }] },
    });
  });
  lines.push({ type: 'assistant', timestamp: ts, message: { id: 'last', model: 'claude-opus-5-5', usage, content: [] } });
  writeFileSync(join(dir, 's.jsonl'), lines.map((l) => JSON.stringify(l)).join('\n'));
  const out = join(home, 'out.json');
  const r = spawnSync('python3', [script, '--hours', '1', '--sources', '--json', out], {
    env: { ...process.env, HOME: home }, encoding: 'utf8',
  });
  expect(r.status, r.stderr).toBe(0);
  const sessions = JSON.parse(readFileSync(out, 'utf8'));
  expect(sessions).toHaveLength(1);
  return sessions[0].unit['end-rules re-sends'] ?? 0;
}

describe('usage.py end-rules re-sends', () => {
  it('counts the turn after a refused guide step complete', () => {
    expect(resends([{ name: 'Bash', input: { command: `guide step '{"page":"complete","task":"t1"}'` } }])).toBe(1);
  });

  it('counts a complete sent on stdin', () => {
    const command = `guide step - <<'JSON'\n{"page":"complete","task":"t1","evidence":"it's done"}\nJSON`;
    expect(resends([{ name: 'Bash', input: { command } }])).toBe(1);
  });

  it('does not count reading the script with cat, sed or Read', () => {
    expect(resends([
      { name: 'Bash', input: { command: 'cat scripts/usage.py' } },
      { name: 'Bash', input: { command: 'sed -n 120,130p scripts/usage.py' } },
      { name: 'Read', input: { file_path: '/x/scripts/usage.py' } },
    ])).toBe(0);
  });

  it('does not count other guide pages that print the phrase', () => {
    expect(resends([{ name: 'Bash', input: { command: `guide step '{"page":"moment","task":"t1"}'` } }])).toBe(0);
  });
});
