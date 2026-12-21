import {
  byId,
  cls,
  el,
  hide,
  listen,
  setTrustedHTML,
  show,
  text,
  visible,
} from '../dom';
import {
  computed,
  createDisposalScope,
  effect,
  type ReadonlySignal,
  signal,
  withScope,
} from '../reactive';
import { getLatencyStatus } from './formatters';
import { buildHUDView, type HUDInput } from './hud';

export interface HUDChromeViewDeps {
  queueLayoutSync: () => void;
  onStatusText: (text: string | null) => void;
}

export interface HUDChromeView {
  setMobile: (isMobile: boolean) => void;
  update: (input: Omit<HUDInput, 'isMobile'>) => void;
  updateLatency: (latencyMs: number | null) => void;
  updateFleetStatus: (status: string, ariaLabel?: string) => void;
  toggleHelpOverlay: () => void;
  /** Opens the help overlay if needed and scrolls the named section into view. */
  openHelpSection: (sectionElementId: string) => void;
  updateSoundButton: (muted: boolean) => void;
  bindTurnTimerSignal: (
    timerSignal: ReadonlySignal<{
      text: string;
      className: string;
    } | null>,
  ) => void;
  showAttackButton: (isVisible: boolean) => void;
  showFireButton: (isVisible: boolean) => void;
  dispose: () => void;
}

const HELP_OVERLAY_FOCUSABLE =
  'button, [href], input, select, textarea, [tabindex]:not([tabindex="-1"])';
const HUD_ACTION_BUTTON_DISPLAY = 'inline-flex';

const getFocusableHelpElements = (container: HTMLElement): HTMLElement[] => {
  return Array.from(
    container.querySelectorAll<HTMLElement>(HELP_OVERLAY_FOCUSABLE),
  ).filter(
    (element) =>
      !element.hasAttribute('disabled') &&
      element.getAttribute('aria-hidden') !== 'true',
  );
};

export const createHUDChromeView = (deps: HUDChromeViewDeps): HUDChromeView => {
  const scope = createDisposalScope();
  let helpOverlayReturnFocusEl: HTMLElement | null = null;
  const inputSignal = signal<Omit<HUDInput, 'isMobile'> | null>(null);
  const isMobileSignal = signal(false);
  const latencySignal = signal<number | null>(null);
  const fleetStatusPresentation = signal<{ text: string; aria: string }>({
    text: '',
    aria: '',
  });
  const helpOverlayVisibleSignal = signal(false);
  const soundMutedSignal = signal(false);
  const hiddenTurnTimerSignal = signal<{
    text: string;
    className: string;
  } | null>(null);
  const turnTimerSourceSignal = signal<
    ReadonlySignal<{
      text: string;
      className: string;
    } | null>
  >(hiddenTurnTimerSignal);
  const attackButtonVisibleSignal = signal(false);
  const fireButtonVisibleSignal = signal(false);

  const turnInfoEl = byId('turnInfo');
  const phaseInfoEl = byId('phaseInfo');
  const objectiveCompassEl = byId('objectiveCompass');
  const objectiveEl = byId('objective');
  const fuelGaugeEl = byId('fuelGauge');
  const undoBtn = byId('undoBtn');
  const skipShipBtn = byId('skipShipBtn');
  const confirmBtn = byId('confirmBtn');
  const landFromOrbitBtn = byId<HTMLButtonElement>('landFromOrbitBtn');
  const overloadBtn = byId<HTMLButtonElement>('overloadBtn');
  const selectFleetBtn = byId<HTMLButtonElement>('selectFleetBtn');
  const launchMineBtn = byId<HTMLButtonElement>('launchMineBtn');
  const launchTorpedoBtn = byId<HTMLButtonElement>('launchTorpedoBtn');
  const launchNukeBtn = byId<HTMLButtonElement>('launchNukeBtn');
  const emplaceBaseBtn = byId<HTMLButtonElement>('emplaceBaseBtn');
  const nextOrdnanceBtn = byId<HTMLButtonElement>('nextOrdnanceBtn');
  const skipLogisticsBtn = byId('skipLogisticsBtn');
  const confirmTransfersBtn = byId('confirmTransfersBtn');
  const transferPanelEl = byId('transferPanel');
  const hudBottomButtonsEl = byId('hudBottomButtons');
  const latencyEl = byId('latencyInfo');
  const fleetStatusEl = byId('fleetStatus');
  const helpOverlayEl = byId('helpOverlay');
  const helpBtn = byId<HTMLButtonElement>('helpBtn');
  const helpCloseBtn = byId<HTMLButtonElement>('helpCloseBtn');
  const soundBtn = byId('soundBtn');
  const timerEl = byId('turnTimer');
  const attackBtn = byId('attackBtn');
  const fireBtn = byId('fireBtn');
  const boardSummaryEl = document.getElementById(
    'hudBoardSummary',
  ) as HTMLElement | null;

  const setBtnLabel = (btn: HTMLElement, label: string): void => {
    const labelEl = btn.querySelector<HTMLElement>('.btn-label');
    if (labelEl) labelEl.textContent = label;
    else btn.textContent = label;
  };

  const setSelectFleetButtonLabel = (active: boolean): void => {
    const labelEl = selectFleetBtn.querySelector<HTMLElement>('.btn-label');

    if (!labelEl) {
      selectFleetBtn.textContent = active ? 'STEER' : 'SELECT FLEET';
      return;
    }

    if (active) {
      labelEl.textContent = 'STEER';
      return;
    }

    labelEl.replaceChildren(
      el('span', { class: 'btn-label-extra', text: 'SELECT ' }),
      'FLEET',
    );
  };

  const setMobile = (isMobile: boolean): void => {
    isMobileSignal.value = isMobile;
  };

  const update = (input: Omit<HUDInput, 'isMobile'>): void => {
    inputSignal.value = { ...input };
  };

  const updateLatency = (latencyMs: number | null): void => {
    latencySignal.value = latencyMs;
  };

  const updateFleetStatus = (status: string, ariaLabel?: string): void => {
    fleetStatusPresentation.value = {
      text: status,
      aria: status ? (ariaLabel ?? status) : '',
    };
  };

  const focusHelpTop = (): void => {
    helpOverlayEl.scrollTop = 0;
    const helpTitleEl = document.getElementById(
      'helpTitle',
    ) as HTMLElement | null;
    const target = helpTitleEl ?? helpOverlayEl;
    if (!target.hasAttribute('tabindex')) {
      target.setAttribute('tabindex', '-1');
    }
    target.focus({ preventScroll: true });
  };

  const toggleHelpOverlay = (): void => {
    const opening = !helpOverlayVisibleSignal.peek();

    if (opening) {
      const activeElement = document.activeElement;
      helpOverlayReturnFocusEl =
        activeElement instanceof HTMLElement ? activeElement : null;
    }

    helpOverlayVisibleSignal.update((value) => !value);

    queueMicrotask(() => {
      if (opening) {
        focusHelpTop();
        return;
      }

      const restoreTarget = helpOverlayReturnFocusEl;
      helpOverlayReturnFocusEl = null;
      (restoreTarget ?? helpBtn).focus();
    });
  };

  const openHelpSection = (sectionElementId: string): void => {
    const wasOpen = helpOverlayVisibleSignal.peek();
    if (!wasOpen) {
      const activeElement = document.activeElement;
      helpOverlayReturnFocusEl =
        activeElement instanceof HTMLElement ? activeElement : null;
      helpOverlayVisibleSignal.value = true;
    }

    const scrollToTarget = (): void => {
      const target = document.getElementById(sectionElementId);
      target?.scrollIntoView({ behavior: 'smooth', block: 'start' });
    };

    requestAnimationFrame(() => {
      scrollToTarget();
      if (!wasOpen) {
        helpCloseBtn.focus({ preventScroll: true });
      }
    });
  };

  const updateSoundButton = (muted: boolean): void => {
    soundMutedSignal.value = muted;
  };

  const bindTurnTimerSignal = (
    timerSignal: ReadonlySignal<{
      text: string;
      className: string;
    } | null>,
  ): void => {
    turnTimerSourceSignal.value = timerSignal;
  };

  const showAttackButton = (isVisible: boolean): void => {
    attackButtonVisibleSignal.value = isVisible;
    deps.queueLayoutSync();
  };

  const showFireButton = (isVisible: boolean): void => {
    fireButtonVisibleSignal.value = isVisible;
    deps.queueLayoutSync();
  };

  const dispose = (): void => {
    scope.dispose();
  };

  withScope(scope, () => {
    const viewSignal = computed(() => {
      const input = inputSignal.value;

      if (!input) return null;

      const hudView = buildHUDView({
        ...input,
        isMobile: isMobileSignal.value,
      });

      return {
        input,
        hudView,
        statusOverrideText: input.statusOverrideText ?? null,
        suppressActionButtons: input.suppressActionButtons ?? false,
      };
    });

    const statusTextSignal = computed(() => {
      const state = viewSignal.value;

      return state?.statusOverrideText ?? state?.hudView.statusText ?? null;
    });

    effect(() => {
      const state = viewSignal.value;

      if (!state) return;
      const { hudView } = state;
      const hideActions = state.suppressActionButtons;

      text(turnInfoEl, hudView.turnText);
      text(phaseInfoEl, hudView.phaseText);
      text(objectiveEl, hudView.objectiveText);

      if (boardSummaryEl) {
        text(
          boardSummaryEl,
          `${hudView.turnText}. ${hudView.phaseText}. ${hudView.objectiveText}`,
        );
      }

      const compassDeg = hudView.objectiveCompassDegrees;
      if (compassDeg !== null) {
        show(objectiveCompassEl, 'inline-flex');
        objectiveCompassEl.style.transform = `rotate(${compassDeg}deg)`;
        objectiveCompassEl.title = 'Direction to objective (map)';
      } else {
        hide(objectiveCompassEl);
        objectiveCompassEl.style.transform = '';
        objectiveCompassEl.title = '';
      }

      text(fuelGaugeEl, hudView.fuelGaugeText);

      visible(
        undoBtn,
        !hideActions && hudView.undoVisible,
        HUD_ACTION_BUTTON_DISPLAY,
      );
      visible(
        skipShipBtn,
        !hideActions && hudView.skipShipVisible,
        HUD_ACTION_BUTTON_DISPLAY,
      );
      setBtnLabel(skipShipBtn, hudView.skipShipLabel);
      visible(
        confirmBtn,
        !hideActions && hudView.confirmVisible,
        HUD_ACTION_BUTTON_DISPLAY,
      );
      setBtnLabel(confirmBtn, hudView.confirmLabel);
      visible(
        landFromOrbitBtn,
        !hideActions && hudView.landFromOrbit.visible,
        HUD_ACTION_BUTTON_DISPLAY,
      );
      landFromOrbitBtn.disabled = hudView.landFromOrbit.disabled;
      landFromOrbitBtn.style.opacity = hudView.landFromOrbit.opacity;
      landFromOrbitBtn.title = hudView.landFromOrbit.title;
      setBtnLabel(
        landFromOrbitBtn,
        hudView.landFromOrbit.label ??
          (hudView.landFromOrbit.title.startsWith('Landing')
            ? 'LANDING'
            : 'LAND'),
      );
      visible(
        overloadBtn,
        !hideActions && hudView.overload.visible,
        HUD_ACTION_BUTTON_DISPLAY,
      );
      overloadBtn.disabled = hudView.overload.disabled;
      overloadBtn.style.opacity = hudView.overload.opacity;
      overloadBtn.title = hudView.overload.title;
      overloadBtn.classList.toggle(
        'is-active',
        hudView.overload.label === 'OVERLOAD ON',
      );
      setBtnLabel(overloadBtn, hudView.overload.label ?? 'OVERLOAD');

      visible(
        selectFleetBtn,
        !hideActions && hudView.selectFleet.visible,
        HUD_ACTION_BUTTON_DISPLAY,
      );
      selectFleetBtn.classList.toggle('is-active', hudView.selectFleet.active);
      setSelectFleetButtonLabel(hudView.selectFleet.active);

      visible(
        launchMineBtn,
        !hideActions && hudView.launchMine.visible,
        HUD_ACTION_BUTTON_DISPLAY,
      );
      visible(
        launchTorpedoBtn,
        !hideActions && hudView.launchTorpedo.visible,
        HUD_ACTION_BUTTON_DISPLAY,
      );
      visible(
        launchNukeBtn,
        !hideActions && hudView.launchNuke.visible,
        HUD_ACTION_BUTTON_DISPLAY,
      );
      visible(
        emplaceBaseBtn,
        !hideActions && hudView.emplaceBase.visible,
        HUD_ACTION_BUTTON_DISPLAY,
      );
      visible(
        nextOrdnanceBtn,
        !hideActions && hudView.nextOrdnance.visible,
        HUD_ACTION_BUTTON_DISPLAY,
      );
      setBtnLabel(nextOrdnanceBtn, hudView.nextOrdnance.label);
      nextOrdnanceBtn.className = hudView.nextOrdnance.className;
      nextOrdnanceBtn.disabled = hudView.nextOrdnance.disabled;
      nextOrdnanceBtn.style.opacity = hudView.nextOrdnance.opacity;
      nextOrdnanceBtn.title = hudView.nextOrdnance.title;

      launchMineBtn.disabled = hudView.launchMine.disabled;
      launchTorpedoBtn.disabled = hudView.launchTorpedo.disabled;
      launchNukeBtn.disabled = hudView.launchNuke.disabled;
      emplaceBaseBtn.disabled = hudView.emplaceBase.disabled;

      launchMineBtn.classList.toggle(
        'active',
        hudView.queuedOrdnanceType === 'mine',
      );
      launchTorpedoBtn.classList.toggle(
        'active',
        hudView.queuedOrdnanceType === 'torpedo',
      );
      launchNukeBtn.classList.toggle(
        'active',
        hudView.queuedOrdnanceType === 'nuke',
      );

      launchMineBtn.style.opacity = hudView.launchMine.opacity;
      launchTorpedoBtn.style.opacity = hudView.launchTorpedo.opacity;
      launchNukeBtn.style.opacity = hudView.launchNuke.opacity;
      emplaceBaseBtn.style.opacity = hudView.emplaceBase.opacity;

      launchMineBtn.title = hudView.launchMine.title;
      launchTorpedoBtn.title = hudView.launchTorpedo.title;
      launchNukeBtn.title = hudView.launchNuke.title;
      emplaceBaseBtn.title = hudView.emplaceBase.title;

      visible(
        skipLogisticsBtn,
        !hideActions && hudView.skipLogisticsVisible,
        HUD_ACTION_BUTTON_DISPLAY,
      );
      visible(
        confirmTransfersBtn,
        !hideActions && hudView.confirmTransfersVisible,
        HUD_ACTION_BUTTON_DISPLAY,
      );
      visible(
        transferPanelEl,
        !hideActions && hudView.showTransferPanel,
        'block',
      );

      deps.queueLayoutSync();
    });

    effect(() => {
      const state = viewSignal.value;
      const attackVisible = attackButtonVisibleSignal.value;
      const fireVisible = fireButtonVisibleSignal.value;
      const hasButtons =
        !!state &&
        !state.suppressActionButtons &&
        (state.hudView.undoVisible ||
          state.hudView.skipShipVisible ||
          state.hudView.confirmVisible ||
          state.hudView.landFromOrbit.visible ||
          state.hudView.overload.visible ||
          state.hudView.selectFleet.visible ||
          state.hudView.launchMine.visible ||
          state.hudView.launchTorpedo.visible ||
          state.hudView.launchNuke.visible ||
          state.hudView.emplaceBase.visible ||
          state.hudView.nextOrdnance.visible ||
          state.hudView.skipLogisticsVisible ||
          state.hudView.confirmTransfersVisible ||
          attackVisible ||
          fireVisible);
      const isEmpty = !hasButtons;

      if (hudBottomButtonsEl.classList.contains('is-empty') !== isEmpty) {
        hudBottomButtonsEl.classList.toggle('is-empty', isEmpty);
        deps.queueLayoutSync();
      }
    });

    effect(() => {
      deps.onStatusText(statusTextSignal.value);
    });

    effect(() => {
      const status = getLatencyStatus(latencySignal.value);

      text(latencyEl, status.text);
      latencyEl.className = status.className;
    });

    effect(() => {
      const { text: fleetText, aria } = fleetStatusPresentation.value;
      fleetStatusEl.textContent = fleetText;
      if (aria) {
        fleetStatusEl.setAttribute('aria-label', aria);
      } else {
        fleetStatusEl.removeAttribute('aria-label');
      }
    });
    visible(helpOverlayEl, helpOverlayVisibleSignal, 'flex');

    effect(() => {
      const muted = soundMutedSignal.value;

      setTrustedHTML(
        soundBtn,
        muted
          ? '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polygon points="11 5 6 9 2 9 2 15 6 15 11 19 11 5"/><line x1="23" y1="9" x2="17" y2="15"/><line x1="17" y1="9" x2="23" y2="15"/></svg>'
          : '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polygon points="11 5 6 9 2 9 2 15 6 15 11 19 11 5"/><path d="M19.07 4.93a10 10 0 0 1 0 14.14"/><path d="M15.54 8.46a5 5 0 0 1 0 7.07"/></svg>',
      );
      soundBtn.title = muted ? 'Sound off' : 'Sound on';
      soundBtn.setAttribute(
        'aria-label',
        muted ? 'Enable sound effects' : 'Disable sound effects',
      );
      cls(soundBtn, 'muted', muted);
    });

    effect(() => {
      const timer = turnTimerSourceSignal.value.value;
      const nextText = timer?.text ?? '';
      const nextClassName = timer?.className ?? '';
      const didChange =
        timerEl.textContent !== nextText || timerEl.className !== nextClassName;

      text(timerEl, nextText);
      timerEl.className = nextClassName;

      if (didChange) {
        deps.queueLayoutSync();
      }
    });

    effect(() => {
      const hideActions = viewSignal.value?.suppressActionButtons ?? false;
      const attackVisible = attackButtonVisibleSignal.value;

      visible(
        attackBtn,
        !hideActions && attackVisible,
        HUD_ACTION_BUTTON_DISPLAY,
      );
    });

    effect(() => {
      const hideActions = viewSignal.value?.suppressActionButtons ?? false;
      const fireVisible = fireButtonVisibleSignal.value;

      visible(fireBtn, !hideActions && fireVisible, HUD_ACTION_BUTTON_DISPLAY);
      setBtnLabel(fireBtn, 'FINISH COMBAT');
      fireBtn.className = 'btn btn-skip';
    });

    // Clicking the backdrop (the overlay element itself, not its content
    // card) closes the help modal. Without this, users who tap "outside"
    // the card see no response and conclude the overlay is still a
    // silently-intercepting layer on top of their gameplay controls.
    const helpCloseTopBtn = document.getElementById('helpCloseTopBtn');
    if (helpCloseTopBtn) {
      listen(helpCloseTopBtn, 'click', () => {
        if (helpOverlayVisibleSignal.peek()) {
          toggleHelpOverlay();
        }
      });
    }

    // Intercept help TOC links so smooth-scrolling never mutates location.hash.
    listen(helpOverlayEl, 'click', (event) => {
      if (!helpOverlayVisibleSignal.peek()) return;
      if (event.target === helpOverlayEl) {
        toggleHelpOverlay();
        return;
      }
      const target = event.target;
      if (!(target instanceof Element)) return;
      const tocLink = target.closest('.help-toc a[href^="#"]');
      if (!(tocLink instanceof HTMLAnchorElement)) return;
      const sectionId = tocLink.getAttribute('href')?.slice(1);
      if (!sectionId) return;
      const sectionEl = document.getElementById(sectionId);
      if (!sectionEl) return;
      event.preventDefault();
      sectionEl.scrollIntoView({ behavior: 'smooth', block: 'start' });
    });

    listen(helpOverlayEl, 'keydown', (event) => {
      if (!helpOverlayVisibleSignal.peek()) {
        return;
      }

      const keyEvent = event as KeyboardEvent;

      if (
        keyEvent.key === 'Escape' ||
        keyEvent.key === '?' ||
        keyEvent.key === '/'
      ) {
        keyEvent.preventDefault();
        toggleHelpOverlay();
        return;
      }

      if (keyEvent.key !== 'Tab') {
        return;
      }

      const focusable = getFocusableHelpElements(helpOverlayEl);
      if (focusable.length === 0) {
        return;
      }

      const first = focusable[0];
      const last = focusable[focusable.length - 1];
      const active = document.activeElement as HTMLElement | null;
      const onDialogHeader =
        active === helpOverlayEl || active?.id === 'helpTitle';

      if (keyEvent.shiftKey) {
        if (
          active === first ||
          onDialogHeader ||
          !helpOverlayEl.contains(active)
        ) {
          keyEvent.preventDefault();
          last.focus();
        }
        return;
      }

      if (active === last) {
        keyEvent.preventDefault();
        first.focus();
      }
    });
  });

  return {
    setMobile,
    update,
    updateLatency,
    updateFleetStatus,
    toggleHelpOverlay,
    openHelpSection,
    updateSoundButton,
    bindTurnTimerSignal,
    showAttackButton,
    showFireButton,
    dispose,
  };
};
