import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  claudeHelpListsModels,
  claudeRoster,
  extractClaudeModelIds,
  parseClaudeAccountOptions,
  scanModelIds,
} from './backends/claude-models.ts';

/**
 * The Claude roster path, against output captured from THIS machine on 2026-09-15.
 *
 * Why this file exists: `claude models list` is not a command. Run, it is read as a prompt — timed
 * here that day it took 21.3s and exited 1 with `Prompt is too long`, which is why the picker had
 * been quietly showing the hardcoded fallback. So the roster is read off the installed CLI instead,
 * and these are the three real inputs that feed it.
 */

/** Verbatim from `claude --help` (Claude Code 2.1.220), trimmed to the Commands section. */
const REAL_CLAUDE_HELP = `Usage: claude [options] [command] [prompt]

Options:
  --model <model>                       Model for the current session.

Commands:
  agents [options]                      Manage background agents
  auth                                  Manage authentication
  auto-mode                             Inspect or reset auto mode classifier
  doctor                                Check the health of your Claude Code
  mcp                                   Configure and manage MCP servers
  plugin|plugins                        Manage Claude Code plugins
  update|upgrade                        Check for updates and install if
                                        available`;

/** Verbatim `additionalModelOptionsCache` out of this machine's `~/.claude.json`. */
const REAL_CLAUDE_CONFIG = JSON.stringify({
  additionalModelOptionsCache: [
    {
      value: 'claude-fable-5[1m]',
      label: 'Fable',
      description: 'Fable 5 · Most capable for your hardest and longest-running tasks',
    },
    {
      value: 'cc-update-required-1',
      label: 'Fable 5.1 (disabled)',
      description: 'Update to 2.1.255+ to use Fable 5.1',
      disabled: true,
    },
  ],
});

/** A slice of the strings the installed 2.1.220 binary carries, warts included: the dated aliases,
 *  the non-model `claude-code-…` / `claude-desktop-…` / `claude-instant-…` families, and models the
 *  build knows about but this account may never have seen. */
const REAL_BINARY_STRINGS = [
  'claude-code-20250219',
  'claude-desktop-3',
  'claude-instant-1',
  'claude-fable-5',
  'claude-mythos-5',
  'claude-opus-5',
  'claude-sonnet-5',
  'claude-haiku-4-5',
  'claude-haiku-4-5-20251001',
  'claude-opus-4-6',
  'claude-opus-4-6-20251101',
  'claude-sonnet-4-6',
].join('\0');

describe('the installed Claude Code has no model listing command', () => {
  it('says so in its own --help, so the listing commands are never run blind', () => {
    expect(claudeHelpListsModels(REAL_CLAUDE_HELP)).toBe(false);
  });

  it('but a CLI that grows the command wins immediately', () => {
    const help = `${REAL_CLAUDE_HELP}\n  models [options]                      List available models`;
    expect(claudeHelpListsModels(help)).toBe(true);
  });
});

describe('the roster read off the installed CLI', () => {
  const options = parseClaudeAccountOptions(REAL_CLAUDE_CONFIG);
  const binaryIds = extractClaudeModelIds(REAL_BINARY_STRINGS);
  const roster = claudeRoster(options, binaryIds);
  const ids = roster.map(m => m.id);

  it('keeps the account option the CLI itself labelled', () => {
    expect(options[0]).toMatchObject({ id: 'claude-fable-5[1m]', label: 'Fable' });
  });

  it('shows the model the CLI marks unusable, with the CLI’s own reason, last', () => {
    const last = roster.at(-1)!;
    expect(last.id).toBe('cc-update-required-1');
    expect(last.available).toBe(false);
    expect(last.note).toBe('Update to 2.1.255+ to use Fable 5.1');
  });

  it('never lists a model twice because the account spells it with a context marker', () => {
    expect(ids).toContain('claude-fable-5[1m]');
    expect(ids).not.toContain('claude-fable-5');
  });

  it('never lists the dated alias beside the model it is an alias of', () => {
    expect(ids).toContain('claude-haiku-4-5');
    expect(ids).not.toContain('claude-haiku-4-5-20251001');
    expect(ids).toContain('claude-opus-4-6');
    expect(ids).not.toContain('claude-opus-4-6-20251101');
  });

  it('never mistakes the CLI’s non-model families for models', () => {
    expect(ids.some(id => /^claude-(code|desktop|instant)\b/.test(id))).toBe(false);
  });

  it('carries the models the binary knows, newest first', () => {
    expect(ids.filter(id => id.startsWith('claude-'))).toEqual([
      'claude-fable-5[1m]',
      'claude-mythos-5',
      'claude-opus-5',
      'claude-sonnet-5',
      'claude-opus-4-6',
      'claude-sonnet-4-6',
      'claude-haiku-4-5',
    ]);
  });
});

describe('the binary is scanned in chunks, not read whole', () => {
  it('finds the same ids as a whole-file read, including one cut by a chunk edge', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'claude-scan-'));
    const file = join(dir, 'claude');
    // The stream reads 1 MiB at a time: this id straddles the first edge.
    const edge = 1 << 20;
    const cut = 'claude-zeta-9-9';
    const blob = `${'\0'.repeat(edge - 10)}${cut}\0${REAL_BINARY_STRINGS}\0claude-sonnet-4-5`;
    writeFileSync(file, blob, 'latin1');
    try {
      const ids = await scanModelIds(file);
      expect(ids).toEqual(extractClaudeModelIds(blob));
      expect(ids).toContain(cut);
      expect(ids).toContain('claude-sonnet-4-5');
    } finally {
      rmSync(dir, { recursive: true });
    }
  });
});
