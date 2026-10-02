import { createApp } from 'vue';
import App from './App.vue';
import { send } from './bridge';
import { reportWebviewError, reportWindowErrors } from './error-reporting';
import '../webview/style.css';

reportWindowErrors();

const app = createApp(App);
app.config.errorHandler = (err, _instance, info) => {
  reportWebviewError(
    `vue render error (${info}): ${err instanceof Error ? err.message : String(err)}`,
    err instanceof Error ? err.stack : undefined,
  );
};
app.mount('#app');

send({ type: 'webviewEcho' });
