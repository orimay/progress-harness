import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { createCaptureQueue, FILED_LINGER_MS } from './capture-queue.ts';

/** A queue whose host answers on demand, so the window between click and ack is observable. */
function harness() {
  const failures: unknown[] = [];
  const timers: { fn: () => void; ms: number }[] = [];
  let answer!: { resolve: () => void; reject: (e: unknown) => void };
  const queue = createCaptureQueue({
    send: () => new Promise<void>((resolve, reject) => (answer = { resolve, reject })),
    onFailure: e => failures.push(e),
    schedule: (fn, ms) => timers.push({ fn, ms }),
  });
  return { failures, queue, timers, answer: () => answer };
}

const words = (h: ReturnType<typeof harness>) => h.queue.entries.value.map(e => e.words);

describe('the capture queue', () => {
  it('shows the words as queued the instant they are sent', () => {
    const h = harness();
    h.queue.file({ type: 'createTask', ask: 'ship the thing' }, () => undefined);
    expect(words(h)).toEqual(['ship the thing']);
    expect(h.queue.entries.value[0].filed).toBe(false);
  });

  it('marks it filed on the ack and lets it linger, rather than vanishing on the click', async () => {
    const h = harness();
    h.queue.file({ type: 'createTask', ask: 'ship the thing' }, () => undefined);
    h.answer().resolve();
    await Promise.resolve();
    await Promise.resolve();
    expect(h.queue.entries.value[0].filed).toBe(true);
    expect(h.timers[0].ms).toBe(FILED_LINGER_MS);
    h.timers[0].fn();
    expect(h.queue.entries.value).toEqual([]);
  });

  it('hands the words back and reports the refusal, losing nothing the reader wrote', async () => {
    const h = harness();
    const restored: string[] = [];
    h.queue.file({ type: 'createTask', ask: 'ship the thing' }, w => restored.push(w));
    h.answer().reject(new Error('no tracker here'));
    await Promise.resolve();
    await Promise.resolve();
    expect(h.queue.entries.value).toEqual([]);
    expect(restored).toEqual(['ship the thing']);
    expect(String(h.failures[0])).toContain('no tracker here');
  });

  it('keeps several captures apart, in the order they were filed', () => {
    const h = harness();
    h.queue.file({ type: 'createTask', ask: 'first' }, () => undefined);
    h.queue.file({ type: 'createTask', ask: 'second' }, () => undefined);
    expect(words(h)).toEqual(['first', 'second']);
    expect(h.queue.entries.value[0].id).not.toBe(h.queue.entries.value[1].id);
  });
});

describe('what the capture box paints', () => {
  const tab = readFileSync(new URL('./components/TasksTab.vue', import.meta.url), 'utf8');

  it('says the capture is waiting for TRIAGE — it is not a task until triage makes one', () => {
    expect(tab).toContain('waiting for triage');
  });

  it('paints no provisional task row: the tracker names the task, not the webview', () => {
    expect(tab).not.toContain('pending-');
  });
});
