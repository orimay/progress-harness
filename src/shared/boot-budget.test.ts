import { readFileSync } from 'fs';
import { join } from 'path';
import { describe, expect, it } from 'vitest';
import { HOST_BOOT_BUDGET_MS, WEBVIEW_BOOT_STALL_MS } from './boot-budget.ts';

const read = (rel: string) => readFileSync(join(__dirname, rel), 'utf8');

/** Slowest real-window cold start measured: first board frame at +35 s (harness.log, 2026-10-14). */
const SLOWEST_COLD_START_MS = 35_374;

describe('startup does not call a cold start a failure', () => {
  it('gives the host more time than the slowest measured cold start', () => {
    expect(HOST_BOOT_BUDGET_MS).toBeGreaterThan(SLOWEST_COLD_START_MS);
  });

  it('lets the host give its own reason before the webview cries stalled', () => {
    expect(WEBVIEW_BOOT_STALL_MS).toBeGreaterThan(HOST_BOOT_BUDGET_MS);
  });

  it('has no bare boot timeout left in the host or the webview', () => {
    const host = read('../extension/index.ts');
    const bounded = host.slice(host.indexOf('async function boundedPush'));
    expect(bounded.slice(0, bounded.indexOf('\n}\n'))).toContain('HOST_BOOT_BUDGET_MS');
    expect(bounded).not.toMatch(/within 12s/);
    const app = read('../webview/App.vue');
    expect(app).toContain('WEBVIEW_BOOT_STALL_MS');
    expect(app).not.toMatch(/BOOT_STALL_MS = \d/);
  });
});
