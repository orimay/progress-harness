import { describe, expect, it } from 'vitest';
import { reactive, ref } from 'vue';
import { plain } from './plain.ts';

describe('what crosses the port', () => {
  it('turns a Vue reactive array into one structuredClone accepts', () => {
    const attachments = ref([{ name: 'clipboard-1.png', mime: 'image/png', data: 'AAAA' }]);
    const intent = { type: 'createTask', ask: 'see it', attachments: attachments.value };
    // The reactive proxy is exactly what the port refuses.
    expect(() => structuredClone(intent)).toThrow();
    expect(() => structuredClone(plain(intent))).not.toThrow();
    expect(plain(intent)).toEqual({
      type: 'createTask',
      ask: 'see it',
      attachments: [{ name: 'clipboard-1.png', mime: 'image/png', data: 'AAAA' }],
    });
  });

  it('leaves a plain intent exactly as it was', () => {
    const intent = { type: 'start', task: 'abc123' };
    expect(plain(intent)).toEqual(intent);
  });

  it('hands back what it was given when the value cannot be JSON at all', () => {
    const circular: Record<string, unknown> = { type: 'x' };
    circular.self = circular;
    expect(plain(circular)).toBe(circular);
  });

  it('unwraps a nested reactive object too', () => {
    const state = reactive({ rows: [{ id: 1 }] });
    expect(structuredClone(plain({ type: 'y', state }))).toEqual({
      type: 'y',
      state: { rows: [{ id: 1 }] },
    });
  });
});
