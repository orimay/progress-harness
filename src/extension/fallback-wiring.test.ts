import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

/**
 * WHERE THE FALLBACK WALK IS ACTUALLY REACHED FROM, asserted on the source, because the host module
 * cannot be imported without `vscode` (same approach as `supervisor-wiring.test.ts`).
 *
 * `pickFor`, `modelCan` and `visionGate` are each covered by their own unit tests, and all three
 * would stay green while nothing ever called them. These are the call sites that make the walk
 * happen at a spawn — the properties a refactor could quietly undo.
 */
const host = readFileSync(join(__dirname, 'index.ts'), 'utf8');

describe('the triage lane gates on sight, like the task lane', () => {
  // A pasted screenshot arrives on a MESSAGE and the triage worker is the first model to face it:
  // `attachmentListing` tells it "not described yet — open it, then record what you saw".
  it('looks at the message attachments before the triage worker is spawned', () => {
    const picked = host.indexOf("runnableFor('triage', triage)");
    const looked = host.indexOf('describedForTriage(harness, runnable, message)');
    const spawned = host.indexOf("role: 'triage',");
    expect(picked).toBeGreaterThan(-1);
    expect(looked).toBeGreaterThan(picked);
    expect(spawned).toBeGreaterThan(looked);
  });

  it('reads the files off the message, not off a task that does not exist yet', () => {
    expect(host).toContain('attachmentsForMessage(await connectToRoot(), message)');
  });

  it('asks the same gate the task lane asks, over the same chain', () => {
    expect(host).toContain("need: 'vision',");
    // Two callers, one walk, and the walk is the only thing that reaches the gate.
    expect(host.split('walkForDescriptions(harness, assignment, rows, read,').length - 1).toBe(2);
    expect(host.split('visionGateFor(assignment, current)').length - 1).toBe(1);
  });

  /**
   * The task lane HOLDS a task nobody can see for; triage cannot, because the question machinery is
   * keyed by task and there is no task yet. So it runs, and the task it files is held instead.
   */
  it('never stops triage when nothing configured can see', () => {
    const fn = host.slice(host.indexOf('async function describedForTriage'));
    const body = fn.slice(0, fn.indexOf('\n}\n'));
    expect(body).toContain("end.kind === 'blocked'");
    expect(body).not.toContain('holdForDescription');
    expect(body).not.toContain('return false');
  });
});

/**
 * WHAT A LOOK THAT PRODUCED NOTHING COSTS — the three loops that used to re-buy the same run on
 * every dispatch, and the rules that ended them (2026-09-23).
 */
describe('a look that produced no description is never re-bought unchanged', () => {
  const fn = host.slice(host.indexOf('async function walkForDescriptions'));
  const walk = fn.slice(0, fn.indexOf('\n}\n'));

  // The expensive mistake: a whole worker run over a file nobody read, and a judge ruling on
  // whatever it did instead. The chain has another hop — that is what it is for.
  it('never lets the blind lane run in place of the look', () => {
    const lane = host.slice(host.indexOf('async function lookedAtAttachments'));
    const body = lane.slice(0, lane.indexOf('\n}\n'));
    expect(body).toContain("if (end.kind === 'clear') return true;");
    expect(body).toContain("if (end.kind === 'blocked') return holdForDescription(end, taskId);");
    expect(body).toContain('return false;');
  });

  it('walks to the next hop on a refusal, in the same pass', () => {
    expect(walk).toContain("if (outcome === 'described') return { kind: 'clear' };");
    expect(walk).toContain("if (outcome === 'failed') return { kind: 'retry' };");
    // A refusal falls through to the next iteration — it is remembered, so the gate steps over it.
    expect(walk).toContain('for (let hop = 0; hop < MAX_VISION_HOPS; hop += 1)');
  });

  it('re-reads the files rather than trusting the copy it walked in with', () => {
    expect(walk).toContain('current = await reread();');
    expect(walk).toContain('visionGateFor(assignment, current)');
  });

  it('counts a fruitless look against that hop, and steps over a hop that is spent', () => {
    expect(host).toContain('const VISION_ATTEMPT_CAP = 2;');
    expect(host).toContain('countVisionLook(sids, stand.profile.name, stand.model);');
    expect(host).toContain('!visionSpent(profile.name, model, unseen) && seeable(profile, model,');
  });

  // The bound lane is not a stand-in: however many looks were wasted, a model that can read its own
  // file must still gate `clear` and run.
  it('never lets spent looks change what the bound lane may do', () => {
    const gate = host.slice(host.indexOf('function visionGateFor'));
    const body = gate.slice(0, gate.indexOf('\n}\n'));
    expect(body).toContain('capable: seeable,');
    expect(body.indexOf('visionSpent')).toBeGreaterThan(body.indexOf('standIn:'));
  });

  it('salvages a description the run wrote in its answer and never filed', () => {
    const fnSalvage = host.slice(host.indexOf('async function descriptionsLanded'));
    const body = fnSalvage.slice(0, fnSalvage.indexOf('\n}\n'));
    expect(body).toContain('attachmentBySid(db, file.sid)');
    expect(body).toContain('describeAttachment(db, missing[0], said)');
    // One file only: an answer covering two cannot be split without guessing, and a description
    // filed against the wrong image is read as fact by every lane after it.
    expect(body).toContain('missing.length !== 1');
    expect(body).toContain('said.length < 40');
  });
});

describe('no lane falls back silently, whatever moved it', () => {
  const fn = host.slice(host.indexOf('function runnableFor('));
  const body = fn.slice(0, fn.indexOf('\n}\n'));

  /**
   * A cap is not the only reason the bound pair cannot serve — a profile the user switched off is
   * another, and it sets no hold anywhere. Branching on `hold` made that hop silent and, when the
   * chain ran out, returned `undefined` with the lane's reason cleared.
   */
  it('decides on `why` — the flag for "the bound pair could not serve"', () => {
    expect(body).toContain('if (!choice.why)');
    expect(body).not.toContain('if (!choice.hold)');
  });

  it('still says what happened when the reason was not a cap', () => {
    expect(body).toContain("choice.why === 'cap' ? 'session limit' : 'fallback'");
    expect(body).toContain('limitSkip[lane] = choice.reason;');
    expect(body).toContain("recordActivity({ kind: 'lane', lane, text: line });");
  });
});

/**
 * A LOOK THE HOST STOPPED WAITING FOR IS STILL A LOOK (2026-09-23). The child is never killed on
 * silence, so the file it is describing must not be handed to a second describer in the meantime —
 * that would pay twice for one answer, which is what this whole walk exists to stop.
 */
describe('one file, one look at a time', () => {
  it('skips the pass while a look is under way on any of the files', () => {
    expect(host).toContain('const visionLooking = new Set<string>();');
    expect(host).toContain(
      "if (gate.attachments.some(a => visionLooking.has(a.sid))) return { kind: 'retry' };",
    );
  });

  it('holds the file until the child really exits, not until the wait ends', () => {
    expect(host).toContain('for (const sid of sids) visionLooking.add(sid);');
    const exit = host.slice(host.indexOf('onExit: () => {'));
    expect(exit.slice(0, 200)).toContain('visionLooking.delete(sid)');
  });
});
