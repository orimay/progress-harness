import { send } from './bridge';

// Diagnostics: surface webview runtime failures on the host side, where the output channel can
// print them. Without this, a blank board hides the real error (CSP block, missing module, a
// throwing component) behind an empty panel.
export const reportWebviewError = (message: string, stack?: string) => {
  send({ type: 'webviewError', message, stack });
};

/**
 * Chromium's ResizeObserver loop notices: a resize callback changed layout and the browser
 * deferred the rest to the next frame. Nothing failed, so they never reach the banner.
 */
const BENIGN = /^ResizeObserver loop (completed with undelivered notifications|limit exceeded)/;

export function reportWindowErrors(): void {
  window.addEventListener('error', (ev: ErrorEvent) => {
    if (BENIGN.test(ev.message)) return;
    reportWebviewError(
      // `ev.error` is `any` on the DOM type; read it as the unknown it really is.
      ev.message || String(ev.error as unknown),
      (ev.error as Error | undefined)?.stack ??
        (ev.filename ? `${ev.filename}:${ev.lineno}` : undefined),
    );
  });
  window.addEventListener('unhandledrejection', (ev: PromiseRejectionEvent) => {
    const reason: unknown = ev.reason;
    reportWebviewError(
      `unhandled rejection: ${reason instanceof Error ? reason.message : String(reason)}`,
      reason instanceof Error ? reason.stack : undefined,
    );
  });
}
