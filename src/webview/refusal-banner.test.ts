import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

/**
 * A REFUSAL STAYS ON SCREEN UNTIL THE USER TAKES IT DOWN (msg:calmjzn912vgocu7q5aw).
 *
 * "Move to folder" was refused, the refusal reached the banner, and the next patch frame — a board
 * with workers running sends one every few seconds — cleared it. The press looked like it did
 * nothing. The frame handler may still clear the host's own live error; it must not touch the
 * refusal.
 */
const app = readFileSync(resolve(import.meta.dirname, 'App.vue'), 'utf8');
const frameHandler = app.slice(
  app.indexOf("if (ev.data.type === 'snapshot' || ev.data.type === 'patch')"),
  app.indexOf("} else if (ev.data.type === 'error')"),
);

describe('the refusal banner', () => {
  it('is fed by intent failures into its own ref', () => {
    expect(app).toMatch(/onIntentFailure\(\(message, unanswered, id\) => \{[^}]*refusal\.value = message;/);
  });

  it('is not cleared by a snapshot or patch frame', () => {
    expect(frameHandler).not.toBe('');
    expect(frameHandler).not.toContain('refusal');
  });

  it('is shown, and is cleared by dismissing it', () => {
    expect(app).toContain('?? refusal.value');
    expect(app).toMatch(/const dismissError = \(\) => \{[^}]*refusal\.value = null;/);
    expect(app).toContain('@dismiss="dismissError"');
  });
});
