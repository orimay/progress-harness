// @vitest-environment happy-dom
import { beforeEach, describe, expect, it, vi } from 'vitest';

const posted: { type: string; message?: string }[] = [];
vi.stubGlobal('acquireVsCodeApi', () => ({
  postMessage: (msg: { type: string; message?: string }) => posted.push(msg),
}));

const { reportWindowErrors } = await import('./error-reporting');
reportWindowErrors();

/**
 * THE BANNER IS FOR REAL FAILURES (msg:d02lv28zjd9igvq2cud5): the host shows "Something went
 * wrong" for every `webviewError`, so the browser's benign ResizeObserver loop notice must not
 * send one, and a real error still must.
 */
const reported = () => posted.filter(m => m.type === 'webviewError').map(m => m.message);

beforeEach(() => {
  posted.length = 0;
});

describe('window errors reaching the host', () => {
  it('drops the ResizeObserver loop notice', () => {
    window.dispatchEvent(
      new ErrorEvent('error', {
        message: 'ResizeObserver loop completed with undelivered notifications.',
      }),
    );
    expect(reported()).toEqual([]);
  });

  it('still reports any other error', () => {
    window.dispatchEvent(new ErrorEvent('error', { message: 'boom: x is undefined' }));
    expect(reported()).toEqual(['boom: x is undefined']);
  });
});
