// @vitest-environment jsdom
// @vitest-environment-options {"url":"https://delta-v.tre.systems/"}
import { expect, it, vi } from 'vitest';
import { installReportChoice, reportChoice } from './telemetry';

it('only loads visit reporting with permission and stops it on withdrawal', () => {
  vi.useFakeTimers();
  vi.stubGlobal('localStorage', window.sessionStorage);
  document.head.innerHTML = '<meta name="visit-config" content="{}">';
  document.body.innerHTML =
    '<input id="optionalReports" type="checkbox"><span id="reportsStatus"></span>';
  const input = document.querySelector('input');
  if (!input) throw new Error('Missing input');
  const beacon = () => document.querySelector('script[data-cf-beacon]');
  try {
    expect(location.hostname).toBe('delta-v.tre.systems');
    expect(reportChoice()).toBe('off');
    installReportChoice();
    vi.advanceTimersByTime(9000);
    expect(beacon()).toBeNull();
    input.click();
    expect(reportChoice()).toBe('on');
    expect(input.checked).toBe(true);
    input.click();
    vi.advanceTimersByTime(9000);
    expect(beacon()).toBeNull();
    input.click();
    vi.advanceTimersByTime(9000);
    expect(beacon()).not.toBeNull();
    localStorage.setItem('delta-v:optional-reports', 'no');
    window.dispatchEvent(new Event('storage'));
    expect(input.checked).toBe(false);
    expect(beacon()).toBeNull();
    const policy = document.querySelector(
      'meta[http-equiv="Content-Security-Policy"]',
    );
    expect(policy?.getAttribute('content')).toBe(
      "connect-src 'self' wss://delta-v.tre.systems",
    );
  } finally {
    vi.unstubAllGlobals();
    vi.useRealTimers();
  }
});
