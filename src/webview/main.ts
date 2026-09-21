import { createApp } from 'vue';
import App from './App.vue';
import { send } from './bridge';
import '../webview/style.css';

// Diagnostics: surface webview runtime failures on the host side, where the output channel can
// print them. Without this, a blank board hides the real error (CSP block, missing module, a
// throwing component) behind an empty panel.
const report = (message: string, stack?: string) => {
  send({ type: 'webviewError', message, stack });
};

window.addEventListener('error', (ev: ErrorEvent) => {
  report(
    // `ev.error` is `any` on the DOM type; read it as the unknown it really is.
    ev.message || String(ev.error as unknown),
    (ev.error as Error | undefined)?.stack ??
      (ev.filename ? `${ev.filename}:${ev.lineno}` : undefined),
  );
});
window.addEventListener('unhandledrejection', (ev: PromiseRejectionEvent) => {
  const reason: unknown = ev.reason;
  report(
    `unhandled rejection: ${reason instanceof Error ? reason.message : String(reason)}`,
    reason instanceof Error ? reason.stack : undefined,
  );
});

const app = createApp(App);
app.config.errorHandler = (err, _instance, info) => {
  report(
    `vue render error (${info}): ${err instanceof Error ? err.message : String(err)}`,
    err instanceof Error ? err.stack : undefined,
  );
};
app.mount('#app');

send({ type: 'webviewEcho' });
