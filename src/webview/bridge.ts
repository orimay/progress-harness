import type { WebviewIntent } from '../shared/protocol.ts';

declare const acquireVsCodeApi: () => { postMessage(msg: WebviewIntent): void };

const vscode = acquireVsCodeApi();

export function send(intent: WebviewIntent): void {
  vscode.postMessage(intent);
}
