import type { VSCodeTestOptions, VSCodeWorkerOptions } from '@mshanemc/vscode-test-playwright';
import { defineConfig } from '@playwright/test';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));

// One VS Code, one worker: keeps the shared machine light.
export default defineConfig<VSCodeTestOptions, VSCodeWorkerOptions>({
  testDir: here,
  workers: 1,
  timeout: 180_000,
  reporter: 'list',
  outputDir: path.join(here, '..', 'node_modules', '.e2e-results'),
  use: {
    extensionDevelopmentPath: path.join(here, '..'),
    vscodeVersion: 'stable',
    vscodeTrace: 'off',
  },
});
