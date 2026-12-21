// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { signal } from '../reactive';
import { ACTION_BUTTON_IDS } from './events';
import type { HUDInput } from './hud';
import { createHUDChromeView } from './hud-chrome-view';

const installFixture = () => {
  const actionButtons = ACTION_BUTTON_IDS.map((id) =>
    id === 'selectFleetBtn'
      ? `<button id="${id}" style="display:inline-flex"><span class="btn-label"><span class="btn-label-extra">SELECT </span>FLEET</span></button>`
      : `<button id="${id}" style="display:inline-flex"></button>`,
  ).join('');

  document.body.innerHTML = `
    <div id="turnInfo"></div>
    <div id="phaseInfo"></div>
    <span id="objectiveWrap" class="objective-wrap">
      <span id="objectiveCompass" class="objective-compass"></span>
      <span id="objective"></span>
    </span>
    <div id="fuelGauge"></div>
    <div id="latencyInfo"></div>
    <div id="fleetStatus"></div>
    <div id="hudBottomButtons" class="hud-bottom-buttons is-empty"></div>
    <div id="helpOverlay" hidden tabindex="-1">
      <h2 id="helpTitle" tabindex="-1">How to Play</h2>
      <div id="help-group-movement" style="height: 400px">Movement</div>
      <button id="helpCloseBtn"></button>
    </div>
    <button id="helpBtn"></button>
    <button id="soundBtn"></button>
    <div id="turnTimer"></div>
    <div id="transferPanel" hidden></div>
    <div id="actionButtonFixture">${actionButtons}</div>
  `;
};

const buildInput = (
  overrides: Partial<Omit<HUDInput, 'isMobile'>> = {},
): Omit<HUDInput, 'isMobile'> => ({
  turn: 2,
  phase: 'astrogation',
  isMyTurn: true,
  isSpectator: false,
  activePlayer: 0,
  fuel: 8,
  maxFuel: 12,
  hasBurns: true,
  cargoFree: 6,
  cargoMax: 8,
  objective: 'Hold Mars',
  objectiveBearingDeg: null,
  emplaceBaseState: {
    visible: false,
    disabled: true,
    title: '',
  },
  launchMineState: {
    visible: true,
    disabled: false,
    title: '',
  },
  launchTorpedoState: {
    visible: true,
    disabled: false,
    title: '',
  },
  launchNukeState: {
    visible: true,
    disabled: true,
    title: 'Not enough cargo (need 20, have 6)',
  },
  torpedoAccelSteps: null,
  allOrdnanceShipsAcknowledged: false,
  queuedOrdnanceType: null,
  queuedLaunchCount: 0,
  astrogationCtx: {
    selectedShipLanded: false,
    selectedShipDisabled: false,
    selectedShipHasBurn: true,
    allShipsAcknowledged: false,
    multipleShipsAlive: true,
    hasSelection: true,
  },
  speed: 0,
  fuelToStop: 0,
  courseSummary: null,
  ...overrides,
});

describe('HUDChromeView', () => {
  beforeEach(() => {
    installFixture();
  });

  it('renders HUD state and alerts only when the phase key changes', () => {
    const queueLayoutSync = vi.fn();
    const onStatusText = vi.fn();
    const view = createHUDChromeView({
      queueLayoutSync,
      onStatusText,
    });

    view.update(buildInput());

    expect(document.getElementById('turnInfo')?.textContent).toBe('Turn 2');
    expect(document.getElementById('phaseInfo')?.textContent).toBe(
      'ASTROGATION',
    );
    expect(document.getElementById('objective')?.textContent).toBe('Hold Mars');
    expect(document.getElementById('fuelGauge')?.textContent).toBe(
      'Fuel: 8/12',
    );
    expect(onStatusText).toHaveBeenCalledWith(
      expect.stringContaining('Select another ship'),
    );
    const undoBtn = document.getElementById('undoBtn') as HTMLElement;
    const confirmBtn = document.getElementById('confirmBtn') as HTMLElement;
    expect(undoBtn.hasAttribute('hidden')).toBe(false);
    expect(undoBtn.style.display).toBe('inline-flex');
    expect(confirmBtn.hasAttribute('hidden')).toBe(true);
    expect(queueLayoutSync).toHaveBeenCalled();
    expect(
      document
        .getElementById('hudBottomButtons')
        ?.classList.contains('is-empty'),
    ).toBe(false);
  });

  it('shows and rotates the objective compass when bearing is set', () => {
    const view = createHUDChromeView({
      queueLayoutSync: vi.fn(),
      onStatusText: vi.fn(),
    });

    view.update(buildInput());
    const compass = document.getElementById('objectiveCompass') as HTMLElement;
    expect(compass.hasAttribute('hidden')).toBe(true);

    view.update(buildInput({ objectiveBearingDeg: -30 }));
    expect(compass.hasAttribute('hidden')).toBe(false);
    expect(compass.style.display).toBe('inline-flex');
    expect(compass.style.transform).toBe('rotate(-30deg)');
  });

  it('keeps the full fleet label and restores it after steer mode', () => {
    const view = createHUDChromeView({
      queueLayoutSync: vi.fn(),
      onStatusText: vi.fn(),
    });
    const button = document.getElementById(
      'selectFleetBtn',
    ) as HTMLButtonElement;

    view.update(
      buildInput({
        astrogationCtx: {
          ...buildInput().astrogationCtx,
          fleetGroupSize: 0,
        },
      }),
    );
    expect(button.textContent).toBe('SELECT FLEET');
    expect(button.querySelector('.btn-label-extra')?.textContent).toBe(
      'SELECT ',
    );

    view.update(
      buildInput({
        astrogationCtx: {
          ...buildInput().astrogationCtx,
          fleetGroupSize: 2,
        },
      }),
    );
    expect(button.textContent).toBe('STEER');

    view.update(
      buildInput({
        astrogationCtx: {
          ...buildInput().astrogationCtx,
          fleetGroupSize: 0,
        },
      }),
    );
    expect(button.textContent).toBe('SELECT FLEET');
    expect(button.querySelector('.btn-label-extra')).not.toBeNull();
  });

  it('renders separate ordnance skip and confirm buttons', () => {
    const view = createHUDChromeView({
      queueLayoutSync: vi.fn(),
      onStatusText: vi.fn(),
    });

    view.update(
      buildInput({
        phase: 'ordnance',
        launchMineState: {
          visible: true,
          disabled: false,
          title: '',
        },
      }),
    );

    const nextBtn = document.getElementById(
      'nextOrdnanceBtn',
    ) as HTMLButtonElement;

    expect(nextBtn.hasAttribute('hidden')).toBe(false);
    expect(nextBtn.textContent).toBe('SKIP');
    expect(nextBtn.disabled).toBe(false);

    view.update(
      buildInput({
        phase: 'ordnance',
        allOrdnanceShipsAcknowledged: true,
        launchMineState: {
          visible: true,
          disabled: false,
          title: '',
        },
      }),
    );

    expect(nextBtn.hasAttribute('hidden')).toBe(true);
  });

  it('updates HUD chrome helpers and applies movement presentation overrides', async () => {
    const queueLayoutSync = vi.fn();
    const onStatusText = vi.fn();
    const turnTimerSignal = signal<{
      text: string;
      className: string;
    } | null>(null);
    const view = createHUDChromeView({
      queueLayoutSync,
      onStatusText,
    });
    view.bindTurnTimerSignal(turnTimerSignal);

    view.updateLatency(275);
    expect(document.getElementById('latencyInfo')?.textContent).toBe('275ms');
    expect(document.getElementById('latencyInfo')?.className).toContain(
      'latency-bad',
    );

    view.updateFleetStatus('2 ships ready');
    const fleetStatus = document.getElementById('fleetStatus');
    expect(fleetStatus?.textContent).toBe('2 ships ready');
    expect(fleetStatus?.getAttribute('aria-label')).toBe('2 ships ready');

    view.updateFleetStatus('1T', '1 torpedo in flight');
    expect(fleetStatus?.textContent).toBe('1T');
    expect(fleetStatus?.getAttribute('aria-label')).toBe('1 torpedo in flight');

    const helpBtn = document.getElementById('helpBtn') as HTMLButtonElement;
    helpBtn.focus();
    const helpOverlay = document.getElementById('helpOverlay') as HTMLElement;
    const helpTitle = document.getElementById('helpTitle') as HTMLElement;
    helpOverlay.scrollTop = 250;
    view.toggleHelpOverlay();
    await Promise.resolve();
    expect(helpOverlay.hasAttribute('hidden')).toBe(false);
    expect(helpOverlay.style.display).toBe('flex');
    expect(helpOverlay.scrollTop).toBe(0);
    expect(document.activeElement).toBe(helpTitle);
    view.toggleHelpOverlay();
    await Promise.resolve();
    expect(helpOverlay.hasAttribute('hidden')).toBe(true);
    expect(document.activeElement).toBe(helpBtn);

    view.updateSoundButton(true);
    const soundBtn = document.getElementById('soundBtn') as HTMLButtonElement;
    expect(soundBtn.querySelector('svg')).not.toBeNull();
    expect(soundBtn.innerHTML).toContain('line');
    expect(soundBtn.classList.contains('muted')).toBe(true);

    turnTimerSignal.value = {
      text: '00:15',
      className: 'timer-warning',
    };
    expect(document.getElementById('turnTimer')?.textContent).toBe('00:15');
    expect(document.getElementById('turnTimer')?.className).toBe(
      'timer-warning',
    );

    view.showAttackButton(true);
    const attackBtn = document.getElementById('attackBtn') as HTMLElement;
    expect(attackBtn.hasAttribute('hidden')).toBe(false);
    expect(attackBtn.style.display).toBe('inline-flex');

    view.showFireButton(true);
    const fireBtn = document.getElementById('fireBtn') as HTMLElement;
    expect(fireBtn.textContent).toBe('FINISH COMBAT');
    expect(fireBtn.style.display).toBe('inline-flex');

    view.update(
      buildInput({
        statusOverrideText: 'Ships moving...',
        suppressActionButtons: true,
      }),
    );

    expect(onStatusText).toHaveBeenCalledWith('Ships moving...');
    for (const id of ACTION_BUTTON_IDS) {
      expect(
        (document.getElementById(id) as HTMLElement).hasAttribute('hidden'),
      ).toBe(true);
    }

    turnTimerSignal.value = null;
    expect(document.getElementById('turnTimer')?.textContent).toBe('');
    expect(queueLayoutSync.mock.calls.length).toBeGreaterThanOrEqual(5);
    expect(
      document
        .getElementById('hudBottomButtons')
        ?.classList.contains('is-empty'),
    ).toBe(true);
  });

  it('opens help to a section and scrolls the target into view', async () => {
    const scrollIntoView = vi.fn();
    const movement = document.getElementById(
      'help-group-movement',
    ) as HTMLElement;
    movement.scrollIntoView = scrollIntoView;

    const view = createHUDChromeView({
      queueLayoutSync: vi.fn(),
      onStatusText: vi.fn(),
    });

    const helpOverlay = document.getElementById('helpOverlay') as HTMLElement;
    const helpCloseBtn = document.getElementById(
      'helpCloseBtn',
    ) as HTMLButtonElement;
    const originalFocus = helpCloseBtn.focus.bind(helpCloseBtn);
    const helpCloseFocus = vi.fn((options?: FocusOptions) =>
      originalFocus(options),
    );
    helpCloseBtn.focus = helpCloseFocus;

    view.openHelpSection('help-group-movement');
    await new Promise((r) => {
      requestAnimationFrame(() => r(undefined));
    });

    expect(helpOverlay.hasAttribute('hidden')).toBe(false);
    expect(scrollIntoView).toHaveBeenCalledWith({
      behavior: 'smooth',
      block: 'start',
    });
    expect(helpCloseFocus).toHaveBeenCalledWith({ preventScroll: true });
    expect(document.activeElement).toBe(helpCloseBtn);
  });

  it('traps focus inside the help overlay and closes it on Escape', async () => {
    const view = createHUDChromeView({
      queueLayoutSync: vi.fn(),
      onStatusText: vi.fn(),
    });

    const helpBtn = document.getElementById('helpBtn') as HTMLButtonElement;
    const helpTitle = document.getElementById('helpTitle') as HTMLElement;
    const helpCloseBtn = document.getElementById(
      'helpCloseBtn',
    ) as HTMLButtonElement;
    const helpOverlay = document.getElementById('helpOverlay') as HTMLElement;

    helpBtn.focus();
    view.toggleHelpOverlay();
    await Promise.resolve();

    expect(document.activeElement).toBe(helpTitle);

    // Shift+Tab from the top heading wraps to the last focusable button
    const shiftTabEvent = new KeyboardEvent('keydown', {
      key: 'Tab',
      shiftKey: true,
      bubbles: true,
      cancelable: true,
    });
    helpTitle.dispatchEvent(shiftTabEvent);
    expect(shiftTabEvent.defaultPrevented).toBe(true);
    expect(document.activeElement).toBe(helpCloseBtn);

    const tabEvent = new KeyboardEvent('keydown', {
      key: 'Tab',
      bubbles: true,
      cancelable: true,
    });
    helpCloseBtn.dispatchEvent(tabEvent);

    expect(tabEvent.defaultPrevented).toBe(true);
    expect(document.activeElement).toBe(helpCloseBtn);

    const escapeEvent = new KeyboardEvent('keydown', {
      key: 'Escape',
      bubbles: true,
      cancelable: true,
    });
    helpOverlay.dispatchEvent(escapeEvent);
    await Promise.resolve();

    expect(escapeEvent.defaultPrevented).toBe(true);
    expect(helpOverlay.hasAttribute('hidden')).toBe(true);
    expect(document.activeElement).toBe(helpBtn);
  });

  it('recomputes status text when the mobile breakpoint changes', () => {
    const onStatusText = vi.fn();
    const view = createHUDChromeView({
      queueLayoutSync: vi.fn(),
      onStatusText,
    });

    view.update(
      buildInput({
        astrogationCtx: {
          selectedShipLanded: true,
          selectedShipDisabled: false,
          selectedShipHasBurn: false,
          allShipsAcknowledged: false,
          multipleShipsAlive: false,
          hasSelection: true,
        },
      }),
    );

    expect(onStatusText).toHaveBeenLastCalledWith(
      'Click a direction to burn (1 fuel)',
    );

    view.setMobile(true);

    expect(onStatusText).toHaveBeenLastCalledWith(
      'Tap a direction to burn (1 fuel)',
    );
  });

  it('re-renders even when update reuses the same input object reference', () => {
    const onStatusText = vi.fn();
    const view = createHUDChromeView({
      queueLayoutSync: vi.fn(),
      onStatusText,
    });
    const input = buildInput({
      astrogationCtx: {
        selectedShipLanded: true,
        selectedShipDisabled: false,
        selectedShipHasBurn: false,
        allShipsAcknowledged: false,
        multipleShipsAlive: false,
        hasSelection: true,
      },
    });

    view.update(input);
    expect(onStatusText).toHaveBeenLastCalledWith(
      'Click a direction to burn (1 fuel)',
    );

    input.astrogationCtx.selectedShipLanded = false;
    input.astrogationCtx.selectedShipHasBurn = true;
    view.update(input);

    expect(onStatusText).toHaveBeenLastCalledWith('Burn set · Confirm (Enter)');
  });

  it('disposes the reactive HUD effects cleanly', () => {
    const onStatusText = vi.fn();
    const view = createHUDChromeView({
      queueLayoutSync: vi.fn(),
      onStatusText,
    });

    view.update(buildInput());
    const callsBeforeDispose = onStatusText.mock.calls.length;

    view.dispose();
    view.setMobile(true);
    view.update(
      buildInput({
        astrogationCtx: {
          selectedShipLanded: true,
          selectedShipDisabled: false,
          selectedShipHasBurn: false,
          allShipsAcknowledged: false,
          multipleShipsAlive: false,
          hasSelection: true,
        },
      }),
    );

    expect(onStatusText).toHaveBeenCalledTimes(callsBeforeDispose);
  });
});
