import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  clearModelRefusals,
  countModelRefusal,
  detectModelRefusal,
  modelRefusalAdvice,
  modelRefusalLine,
  REFUSALS_BEFORE_THE_JUDGE,
} from './model-refusal.ts';

/**
 * A worker whose FIRST request the provider refused. Every string here is verbatim from the runs
 * measured on 2026-09-21 (see the module header) — the point of this file is that the harness keeps
 * recognising exactly what the CLI and the transcript actually print, not a paraphrase of it.
 */

/** What Claude Code prints as the assistant's answer — all the stdout tail carries. */
const STDOUT_REFUSAL =
  "API Error: Opus 5's safeguards flagged this message (https://www.anthropic.com/legal/aup). " +
  "This sometimes happens with safe, normal conversations. Claude Code can't respond to this " +
  'message with Opus 5';

/** The transcript's own entry for the same event, as one JSONL line. */
const TRANSCRIPT_REFUSAL = JSON.stringify({
  type: 'system',
  subtype: 'model_refusal_no_fallback',
  originalModel: 'claude-opus-5',
  requestId: 'req_011CfDzAduZzjsQR9P2Ssk5C',
  apiRefusalCategory: 'reasoning_extraction',
  apiRefusalExplanation:
    "This request was blocked as it seems to violate Anthropic's Terms of Service restrictions on reverse engineering or duplicating model outputs.",
});

describe('detectModelRefusal', () => {
  it('reads the refusal off the stdout tail, which is sometimes all there is', () => {
    const refusal = detectModelRefusal(`some earlier output\n${STDOUT_REFUSAL}\n`);
    expect(refusal).toBeDefined();
    expect(refusal?.model).toBe('Opus 5');
  });

  it('reads the category and the request id when the transcript line is in the tail', () => {
    const refusal = detectModelRefusal(TRANSCRIPT_REFUSAL);
    expect(refusal?.category).toBe('reasoning_extraction');
    expect(refusal?.requestId).toBe('req_011CfDzAduZzjsQR9P2Ssk5C');
  });

  it('recognises the subtype alone — the category is extra, never the trigger', () => {
    expect(detectModelRefusal('... "subtype":"model_refusal_no_fallback" ...')).toEqual({
      category: undefined,
      model: undefined,
      requestId: undefined,
    });
  });

  it('is silent on an ORDINARY quiet run, which must still reach the judge', () => {
    expect(detectModelRefusal('')).toBeUndefined();
    expect(
      detectModelRefusal('guide step {"page":"start"} ok\nnothing else to do, returning\n'),
    ).toBeUndefined();
    // A run that merely TALKED about safeguards (a worker reading this very module, say) is not a
    // refused run: the sentence the provider prints is what counts.
    expect(
      detectModelRefusal('I read model-refusal.ts, which is about safeguards and refusals.'),
    ).toBeUndefined();
  });
});

describe('what the user is told', () => {
  const refusal = { category: 'reasoning_extraction', model: 'Opus 5', requestId: 'req_01A' };

  it('says the run never started and that the task is untouched', () => {
    const line = modelRefusalLine({
      lane: 'task',
      model: 'claude-opus-5',
      refusal,
      subject: '8mtljl5n0rwrb8h09h6n',
    });
    expect(line).toContain('REFUSED BY THE PROVIDER');
    expect(line).toContain('claude-opus-5');
    expect(line).toContain('reasoning_extraction');
    expect(line).toContain('req_01A');
    expect(line).toContain('8mtljl5n0rwrb8h09h6n');
    expect(line).toContain('says nothing about the task');
  });

  it('promises no silent fallback, in both the log line and the notification', () => {
    const line = modelRefusalLine({ lane: 'task', model: 'claude-opus-5', refusal });
    const advice = modelRefusalAdvice({ lane: 'task', model: 'claude-opus-5', refusal });
    expect(line).toContain('nothing has been retried on another model');
    expect(advice).toContain('Nothing was retried on another model');
  });

  it('gives the person the three moves that are actually theirs', () => {
    const advice = modelRefusalAdvice({ lane: 'validate', model: 'claude-opus-5', refusal });
    expect(advice).toContain('re-run it as-is');
    expect(advice).toContain('Profiles tab');
    expect(advice).toContain('report it to Anthropic');
    expect(advice).toContain('req_01A');
  });
});

describe('the streak, which is what eventually reaches the judge', () => {
  it('counts refusals per subject and forgets them the moment one is admitted', () => {
    const key = 'task:streak-test';
    clearModelRefusals(key);
    expect(countModelRefusal(key)).toBe(1);
    expect(countModelRefusal(key)).toBe(2);
    // A run that WAS admitted resets it, whatever that run then did with its turn: the only thing
    // the streak claims is that requests are not getting through.
    clearModelRefusals(key);
    expect(countModelRefusal(key)).toBe(1);
  });

  it('keeps subjects apart — one refused task does not indict the lane', () => {
    clearModelRefusals('task:a');
    clearModelRefusals('validate:a');
    expect(countModelRefusal('task:a')).toBe(1);
    expect(countModelRefusal('validate:a')).toBe(1);
  });

  it('says the streak out loud, and names the threshold as the moment it stops being chance', () => {
    const refusal = { category: 'reasoning_extraction', model: 'Opus 5' };
    const once = modelRefusalLine({ lane: 'task', model: 'claude-opus-5', refusal, streak: 1 });
    expect(once).not.toContain('in a row');
    const twice = modelRefusalLine({ lane: 'task', model: 'claude-opus-5', refusal, streak: 2 });
    expect(twice).toContain('2 refusals in a row');
    expect(twice).not.toContain('supervisor is being asked');
    const at = modelRefusalLine({
      lane: 'task',
      model: 'claude-opus-5',
      refusal,
      streak: REFUSALS_BEFORE_THE_JUDGE,
    });
    expect(at).toContain('supervisor is being asked to rule on it');
  });
});

describe('the lanes are wired to it', () => {
  const host = readFileSync(join(__dirname, 'index.ts'), 'utf8');

  it('checks for a refusal BEFORE the judge is asked, in every lane that spawns', () => {
    // The order is the whole fix: `ruleOnStalledExit` increments the exit streak and writes a note
    // or a question onto the task, which is a statement about the task. A single refusal is not.
    for (const lane of ['task', 'triage', 'validate']) {
      expect(host).toMatch(new RegExp(`reportModelRefusal\\(s, \\{\\s*lane: '${lane}'`));
    }
    const refusalAt = host.search(/reportModelRefusal\(s, \{\s*lane: 'task'/);
    const judgeAt = host.indexOf('const ruled = await ruleOnStalledExit');
    expect(refusalAt).toBeGreaterThan(-1);
    expect(refusalAt).toBeLessThan(judgeAt);
  });

  it('reports a refused TRIAGE run too, the lane with no judge to protect', () => {
    // `runnable`, not the lane's binding: a refusal is recorded against the account that ACTUALLY
    // ran, which differs from the binding whenever a stand-in is covering a capped one.
    expect(host).toMatch(/reportModelRefusal\(s, \{\s*lane: 'triage',\s*assignment: runnable,/);
  });

  it('retries a lone refusal and only hands a STREAK to the judge, with the refusals named', () => {
    // Both halves of the user's ruling (2026-09-21): one refusal goes round again at once and the
    // judge is not told, while a subject that keeps being refused is a fact about the lane and gets
    // the same judge that rules on lanes going nowhere — reading `refused`, not an empty run.
    expect(host).toContain('if (refused && !refused.judge) return TaskSpawn.stalled;');
    expect(host).toContain('if (refused && !refused.judge) return ValidateSpawn.stalled;');
    expect(host.match(/refused: refused\?\.facts,/g)).toHaveLength(2);
    expect(host).toContain('judge: streak >= REFUSALS_BEFORE_THE_JUDGE');
    // …and the judge's case file carries it, rather than the lane paraphrasing it.
    expect(host).toContain('refused: opts.refused,');
    const prompt = readFileSync(join(__dirname, 'supervisor.ts'), 'utf8');
    expect(prompt).toContain('the worker never got a turn');
    expect(prompt).toContain('This is NOT evidence about the task');
  });

  it('forgets the streak when a run is admitted, so a lane cannot inherit an old verdict', () => {
    expect(host).toContain('clearModelRefusals(streakKey)');
  });

  it('never picks another model by itself — user ruling, 2026-09-21', () => {
    const report = host.slice(
      host.indexOf('function reportModelRefusal'),
      host.indexOf('async function ruleOnStalledExit'),
    );
    expect(report).not.toContain('runWorker');
    expect(report).not.toMatch(/model\s*=\s*['"]claude-/);
  });
});
