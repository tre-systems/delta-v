// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { createGameLogView } from './game-log-view';

const installFixture = () => {
  document.body.innerHTML = `
    <div id="gameLog" hidden>
      <div class="game-log-header">
        <span class="game-log-title">Flight Log</span>
        <button type="button" id="gameLogCloseBtn">&times;</button>
      </div>
      <div id="logEntries"></div>
      <div id="chatInputRow" hidden>
        <input id="chatInput" />
        <button id="chatSendBtn"></button>
      </div>
    </div>
    <div id="logLatestBar" hidden>
      <span id="logLatestText"></span>
    </div>
  `;
};

describe('GameLogView', () => {
  beforeEach(() => {
    installFixture();
  });

  it('emits trimmed chat messages and clears the input', () => {
    const onChat = vi.fn<(text: string) => void>();
    const view = createGameLogView({ onChat });
    const input = document.getElementById('chatInput') as HTMLInputElement;

    view.setChatEnabled(true);
    input.value = '  hello there  ';
    input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter' }));

    expect(onChat).toHaveBeenCalledWith('hello there');
    expect(input.value).toBe('');
    const chatRow = document.getElementById('chatInputRow') as HTMLElement;
    expect(chatRow.hasAttribute('hidden')).toBe(false);
  });

  it('hides the floating exit button while desktop chat is active', () => {
    const view = createGameLogView({ onChat: vi.fn() });

    view.setChatEnabled(true);
    view.setScreenMode('hud');

    expect(document.body.classList.contains('game-log-chat-active')).toBe(true);

    view.toggle();
    expect(document.body.classList.contains('game-log-chat-active')).toBe(
      false,
    );

    view.dispose();
    expect(document.body.classList.contains('game-log-chat-active')).toBe(
      false,
    );
  });

  it('collapses to latest bar and expands on toggle', () => {
    Object.defineProperty(window, 'innerWidth', { value: 400, writable: true });
    const view = createGameLogView({ onChat: vi.fn() });
    const gameLog = document.getElementById('gameLog') as HTMLElement;
    const latestBar = document.getElementById('logLatestBar') as HTMLElement;

    view.setScreenMode('hud');
    // The collapsed latest bar stays hidden until the match emits a log
    // line (replay before the first action, fresh game start).
    expect(latestBar.hasAttribute('hidden')).toBe(true);

    view.logText('Move complete', 'log-env');
    expect(latestBar.hasAttribute('hidden')).toBe(false);
    expect(latestBar.style.display).toBe('block');

    view.toggle();
    expect(gameLog.hasAttribute('hidden')).toBe(false);
    expect(gameLog.style.display).toBe('flex');
    expect(latestBar.hasAttribute('hidden')).toBe(true);
    expect(gameLog.classList.contains('mobile-expanded')).toBe(false);

    view.toggle();
    expect(gameLog.hasAttribute('hidden')).toBe(true);
    expect(latestBar.hasAttribute('hidden')).toBe(false);
    expect(latestBar.style.display).toBe('block');
  });

  it('applies the mobile-expanded class when the compact log opens on narrow screens', () => {
    Object.defineProperty(window, 'innerWidth', { value: 400, writable: true });
    const view = createGameLogView({ onChat: vi.fn() });
    const gameLog = document.getElementById('gameLog') as HTMLElement;

    view.setMobile(true, true, 400);
    view.setScreenMode('hud');
    expect(gameLog.classList.contains('mobile-expanded')).toBe(false);

    view.toggle();
    expect(gameLog.classList.contains('mobile-expanded')).toBe(true);
  });

  it('shows log entries and updates latest bar', () => {
    const view = createGameLogView({ onChat: vi.fn() });
    const latestText = document.getElementById('logLatestText') as HTMLElement;

    view.setScreenMode('hud');

    view.logTurn(1, 'You');
    view.logTurn(2, 'Opponent');
    view.logText('Shot fired', 'log-combat');

    const entries = Array.from(
      document.querySelectorAll('#logEntries .log-entry'),
    );

    expect(entries).toHaveLength(2);
    expect(entries[0]?.textContent).toBe('\u2014 Turn 2: Opponent \u2014');
    expect(entries[1]?.textContent).toBe('Shot fired');
    expect(latestText.textContent).toBe('Shot fired');
    expect(latestText.className).toContain('log-combat');
  });

  it('shows status text in latest bar, overriding log text', () => {
    const view = createGameLogView({ onChat: vi.fn() });
    const latestText = document.getElementById('logLatestText') as HTMLElement;

    view.setScreenMode('hud');
    view.logText('Ship moved', 'log-env');
    expect(latestText.textContent).toBe('Ship moved');

    view.setStatusText('Click to set burn direction');
    expect(latestText.textContent).toBe('Click to set burn direction');
    expect(latestText.className).toContain('log-status');

    view.setStatusText(null);
    expect(latestText.textContent).toBe('Ship moved');
    expect(latestText.className).toContain('log-env');
  });

  it('keeps expanded log open when clicking entries and collapses via header close button', () => {
    Object.defineProperty(window, 'innerWidth', { value: 400, writable: true });
    const view = createGameLogView({ onChat: vi.fn() });
    const gameLog = document.getElementById('gameLog') as HTMLElement;
    const logEntries = document.getElementById('logEntries') as HTMLElement;
    const closeBtn = document.getElementById(
      'gameLogCloseBtn',
    ) as HTMLButtonElement;
    const latestBar = document.getElementById('logLatestBar') as HTMLElement;

    view.setScreenMode('hud');
    view.logText('Move complete', 'log-env');
    view.toggle();
    expect(gameLog.hasAttribute('hidden')).toBe(false);
    expect(gameLog.style.display).toBe('flex');

    // Clicking inside log entries does not collapse the drawer
    logEntries.click();
    expect(gameLog.hasAttribute('hidden')).toBe(false);

    // Explicit × button collapses the drawer cleanly
    closeBtn.click();
    expect(gameLog.hasAttribute('hidden')).toBe(true);
    expect(latestBar.hasAttribute('hidden')).toBe(false);
    expect(latestBar.style.display).toBe('block');
  });

  it('disposes chat and toggle listeners cleanly', () => {
    Object.defineProperty(window, 'innerWidth', { value: 400, writable: true });
    const onChat = vi.fn<(text: string) => void>();
    const view = createGameLogView({ onChat });
    const input = document.getElementById('chatInput') as HTMLInputElement;
    const latestBar = document.getElementById('logLatestBar') as HTMLElement;

    view.setChatEnabled(true);
    view.setScreenMode('hud');
    view.dispose();

    input.value = 'hello there';
    input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter' }));
    latestBar.click();

    expect(onChat).not.toHaveBeenCalled();
    expect(
      (document.getElementById('gameLog') as HTMLElement).hasAttribute(
        'hidden',
      ),
    ).toBe(true);
  });
});
