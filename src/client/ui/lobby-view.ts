import { CODE_LENGTH } from '../../shared/constants';
import {
  isValidScenario,
  LOBBY_SCENARIO_DISPLAY_ORDER,
  SCENARIOS,
} from '../../shared/map-data';
import {
  buildDefaultUsername,
  type PublicPlayerProfile,
} from '../../shared/player';
import type { PlayerId } from '../../shared/types/domain';
import {
  byId,
  cls,
  el,
  hide,
  listen,
  setTrustedHTML,
  show,
  text,
} from '../dom';
import {
  hasCompletedMatch,
  loadStoredLocalGameSession,
} from '../game/local-session-store';
import {
  type ClaimNameResult,
  fetchPlayerRank,
  type IssueRecoveryCodeResult,
  issueRecoveryCode,
  postClaimName,
  type RestoreRecoveryCodeResult,
  type RevokeRecoveryCodeResult,
  restoreRecoveryCode,
  revokeRecoveryCode,
} from '../leaderboard/api';
import { TOAST, toastJoinInvalidCode } from '../messages';
import {
  createDisposalScope,
  effect,
  registerDisposer,
  signal,
  withScope,
} from '../reactive';
import { getWebLocalStorage } from '../web-local-storage';
import type { AIDifficulty, UIEvent } from './events';
import { parseJoinInput } from './formatters';
import {
  buildWaitingScreenCopy,
  type WaitingScreenCopy,
  type WaitingScreenState,
} from './screens';

const SCENARIO_PROGRESSION = [
  {
    id: 'start',
    title: 'Start Here',
    description: 'Learn the flight model in a short, focused race.',
    scenarios: new Set(['biplanetary']),
  },
  {
    id: 'combat',
    title: 'Learn Combat',
    description: 'Add weapons and interception to the movement rules.',
    scenarios: new Set(['duel', 'blockade']),
  },
  {
    id: 'missions',
    title: 'Advanced Missions',
    description: 'Apply navigation, asymmetric roles, and logistics.',
    scenarios: new Set(['grandTour', 'escape', 'convoy']),
  },
  {
    id: 'fleets',
    title: 'Fleet Command',
    description: 'Build and command multiple ships in long battles.',
    scenarios: new Set(['fleetAction', 'interplanetaryWar']),
  },
] as const;

export interface LobbyViewDeps {
  emit: (event: UIEvent) => void;
  showMenu: () => void;
  showScenarioSelect: () => void;
  showToast: (message: string, type: 'error' | 'info' | 'success') => void;
  /** Same HUD help toggle as in-game (single listener on `#helpCloseBtn` / `?`). */
  toggleHelpOverlay: () => void;
  getPlayerName: () => string;
  setPlayerName: (name: string) => string;
  getPlayerKey: () => string;
  resetPlayerIdentity: () => { username: string };
  restorePlayerIdentity?: (profile: PublicPlayerProfile) => {
    username: string;
  };
  copyText?: (text: string) => Promise<void> | undefined;
  // Optional network boundary — tests pass a stub so the lobby doesn't
  // hit the real /api/claim-name route.
  postClaimName?: typeof postClaimName;
  fetchPlayerRank?: typeof fetchPlayerRank;
  issueRecoveryCode?: typeof issueRecoveryCode;
  restoreRecoveryCode?: typeof restoreRecoveryCode;
  revokeRecoveryCode?: typeof revokeRecoveryCode;
  /**
   * Reactive online/offline state. When `false`, network-dependent CTAs
   * (Quick Match, Create Private, Join, Leaderboard, Recent Matches,
   * Join as an Agent) are disabled and an offline banner is shown. When the
   * signal flips back to `true`, the CTAs re-enable without a refresh.
   * Omit (tests) to treat the lobby as always online.
   */
  onlineSignal?: { readonly value: boolean };
}

const fleetActionCredits = Array.isArray(SCENARIOS.fleetAction.startingCredits)
  ? SCENARIOS.fleetAction.startingCredits
  : [
      SCENARIOS.fleetAction.startingCredits ?? 0,
      SCENARIOS.fleetAction.startingCredits ?? 0,
    ];

const ASYMMETRIC_SCENARIO_SIDES: Partial<
  Record<string, readonly [string, string]>
> = {
  blockade: ['Packet', 'Corvette'],
  escape: ['Pilgrims', 'Enforcers'],
  convoy: ['Convoy', 'Pirates'],
  fleetAction: [
    `Mars (${fleetActionCredits[0]} MC)`,
    `Venus (${fleetActionCredits[1]} MC)`,
  ],
  interplanetaryWar: ['Terra', 'Mars'],
};

export interface LobbyView {
  onMenuShown: () => void;
  refreshMenuState: () => void;
  getAIDifficulty: () => AIDifficulty;
  setMenuLoading: (loading: boolean, kind?: 'create' | 'quickMatch') => void;
  setWaitingState: (state: WaitingScreenState | null) => void;
  selectCodeInput: () => void;
  dispose: () => void;
}

export const createLobbyView = (deps: LobbyViewDeps): LobbyView => {
  const scope = createDisposalScope();
  const ls = getWebLocalStorage();
  const storedDifficulty =
    (ls?.getItem('aiDifficulty') as AIDifficulty | null) ?? 'normal';
  const aiDifficultySignal = signal<AIDifficulty>(storedDifficulty);
  const pendingAIGameSignal = signal(false);
  const loadingSignal = signal<'create' | 'quickMatch' | null>(null);
  // Start with a blank waiting card — the "Game Created" / "Waiting for
  // opponent..." copy only appears after setWaitingState explicitly
  // activates a private-room or quick-match flow. Keeps the
  // accessibility tree free of pregame text during initial menu boot.
  const waitingCopySignal = signal<WaitingScreenCopy>({
    titleText: '',
    codeText: '',
    codeVariant: 'roomCode',
    statusText: '',
    scenarioText: null,
    showCopyActions: false,
    cancelActionLabel: null,
    quickMatchQueuedAtMs: null,
    officialBotPromptText: null,
    officialBotButtonLabel: null,
  });
  const copyButtonTextSignal = signal('Copy Link');
  const copySpectateTextSignal = signal('Copy Observer Link (view-only)');
  const recoveryBusySignal = signal(false);
  const forgetConfirmSignal = signal(false);
  const queueElapsedTick = signal(0);
  const defaultFetch = globalThis.fetch.bind(globalThis);
  const postClaimImpl = deps.postClaimName ?? postClaimName;
  const postClaim: (opts: {
    playerKey: string;
    username: string;
  }) => Promise<ClaimNameResult> = (opts) =>
    postClaimImpl({ ...opts, fetchImpl: defaultFetch });
  const issueRecoveryImpl = deps.issueRecoveryCode ?? issueRecoveryCode;
  const issueRecovery: (opts: {
    playerKey: string;
  }) => Promise<IssueRecoveryCodeResult> = (opts) =>
    issueRecoveryImpl({ ...opts, fetchImpl: defaultFetch });
  const restoreRecoveryImpl = deps.restoreRecoveryCode ?? restoreRecoveryCode;
  const restoreRecovery: (opts: {
    recoveryCode: string;
  }) => Promise<RestoreRecoveryCodeResult> = (opts) =>
    restoreRecoveryImpl({ ...opts, fetchImpl: defaultFetch });
  const revokeRecoveryImpl = deps.revokeRecoveryCode ?? revokeRecoveryCode;
  const revokeRecovery: (opts: {
    playerKey: string;
  }) => Promise<RevokeRecoveryCodeResult> = (opts) =>
    revokeRecoveryImpl({ ...opts, fetchImpl: defaultFetch });
  const restorePlayerIdentity =
    deps.restorePlayerIdentity ??
    ((profile: PublicPlayerProfile) => ({ username: profile.username }));

  const createBtn = byId<HTMLButtonElement>('createBtn');
  const quickMatchBtn = byId<HTMLButtonElement>('quickMatchBtn');
  const singlePlayerBtn = byId('singlePlayerBtn');
  const playerNameInput = byId<HTMLInputElement>('playerNameInput');
  const saveRecoveryCodeBtn = byId<HTMLButtonElement>('saveRecoveryCodeBtn');
  const restoreCallsignBtn = byId<HTMLButtonElement>('restoreCallsignBtn');
  const forgetCallsignBtn = byId<HTMLButtonElement>('forgetCallsignBtn');
  const recoveryPanel = byId<HTMLElement>('recoveryPanel');
  const recoveryCodeBlock = byId<HTMLElement>('recoveryCodeBlock');
  const recoveryCodeText = byId<HTMLElement>('recoveryCodeText');
  const copyRecoveryCodeBtn = byId<HTMLButtonElement>('copyRecoveryCodeBtn');
  const recoveryRestoreForm = byId<HTMLElement>('recoveryRestoreForm');
  const recoveryCodeInput = byId<HTMLInputElement>('recoveryCodeInput');
  const submitRecoveryCodeBtn = byId<HTMLButtonElement>(
    'submitRecoveryCodeBtn',
  );
  const backBtn = byId('backBtn');
  const scenarioListEl = byId('scenarioList');
  const scenarioAiControlsEl = document.getElementById(
    'scenarioAiControls',
  ) as HTMLElement | null;
  const resumeMatchBannerEl = document.getElementById(
    'resumeMatchBanner',
  ) as HTMLElement | null;
  const resumeMatchMetaEl = document.getElementById(
    'resumeMatchMeta',
  ) as HTMLElement | null;
  const resumeMatchBtn = document.getElementById(
    'resumeMatchBtn',
  ) as HTMLButtonElement | null;
  const dismissResumeBtn = document.getElementById(
    'dismissResumeBtn',
  ) as HTMLButtonElement | null;
  const trainingHighlightEl = document.getElementById(
    'trainingHighlight',
  ) as HTMLElement | null;
  const trainingFlightMenuBtn = document.getElementById(
    'trainingFlightMenuBtn',
  ) as HTMLButtonElement | null;
  const selectedSideByScenario = new Map<string, 'random' | PlayerId>();
  const difficultyButtons = Array.from(
    document.querySelectorAll<HTMLElement>('.btn-difficulty'),
  );
  const joinBtn = byId<HTMLButtonElement>('joinBtn');
  const codeInputEl = byId<HTMLInputElement>('codeInput');
  const menuHowToPlayBtn = byId('menuHowToPlayBtn');
  const copyBtn = byId('copyBtn');
  const copySpectateBtn = byId('copySpectateBtn');
  const cancelWaitingBtn = byId<HTMLButtonElement>('cancelWaitingBtn');
  const waitingTitleEl = byId('waitingTitle');
  const gameCodeEl = byId('gameCode');
  const waitingStatusEl = byId('waitingStatus');
  const officialBotOfferEl = document.getElementById(
    'officialBotOffer',
  ) as HTMLElement | null;
  const officialBotOfferTextEl = document.getElementById(
    'officialBotOfferText',
  ) as HTMLElement | null;
  const officialBotAcceptBtn = document.getElementById(
    'officialBotAcceptBtn',
  ) as HTMLButtonElement | null;
  const waitingScenarioEl = byId('waitingScenario');
  const waitingShareHintEl = document.getElementById(
    'waitingShareHint',
  ) as HTMLElement | null;
  let copyLinkResetTimer: number | null = null;
  let copySpectateResetTimer: number | null = null;

  const clearCopyLinkResetTimer = () => {
    if (copyLinkResetTimer === null) {
      return;
    }

    window.clearTimeout(copyLinkResetTimer);
    copyLinkResetTimer = null;
  };

  const clearCopySpectateResetTimer = () => {
    if (copySpectateResetTimer === null) {
      return;
    }

    window.clearTimeout(copySpectateResetTimer);
    copySpectateResetTimer = null;
  };

  const clearCopyResetTimers = () => {
    clearCopyLinkResetTimer();
    clearCopySpectateResetTimer();
  };

  const isJoinInputValid = (rawValue: string): boolean => {
    return parseJoinInput(rawValue, CODE_LENGTH) !== null;
  };

  const updateJoinButtonState = (): void => {
    const valid = isJoinInputValid(codeInputEl.value);
    (joinBtn as HTMLButtonElement).disabled = !valid;
    if (valid) {
      joinBtn.removeAttribute('title');
    } else {
      joinBtn.title = 'Enter a game code to join';
    }
  };

  const selectDifficulty = (diff: AIDifficulty): void => {
    aiDifficultySignal.value = diff;
    ls?.setItem('aiDifficulty', diff);
  };

  const focusDifficultyButtonInGroup = (
    groupButtons: HTMLElement[],
    index: number,
  ): void => {
    const target = groupButtons[index];
    if (!target) return;

    const diff = target.dataset.difficulty as AIDifficulty | undefined;
    if (!diff) return;

    selectDifficulty(diff);
    target.focus();
  };

  const refreshMenuState = (): void => {
    const saved = ls ? loadStoredLocalGameSession(ls) : null;
    if (resumeMatchBannerEl) {
      if (saved) {
        const scenarioName = isValidScenario(saved.scenario)
          ? SCENARIOS[saved.scenario].name
          : saved.scenario;
        const turnNumber = saved.gameState.turnNumber;
        const diffLabel =
          saved.aiDifficulty.charAt(0).toUpperCase() +
          saved.aiDifficulty.slice(1);
        const modeLabel =
          saved.onboardingEntry === 'training'
            ? 'Training Flight'
            : `${scenarioName} · ${diffLabel} AI`;
        if (resumeMatchMetaEl) {
          text(resumeMatchMetaEl, `${modeLabel} · Turn ${turnNumber}`);
        }
        resumeMatchBannerEl.removeAttribute('hidden');
        resumeMatchBannerEl.style.display = 'flex';
      } else {
        resumeMatchBannerEl.setAttribute('hidden', '');
        resumeMatchBannerEl.style.display = 'none';
      }
    }

    const firstTimePlayer = ls ? !hasCompletedMatch(ls) : true;
    if (trainingHighlightEl) {
      if (firstTimePlayer) {
        trainingHighlightEl.removeAttribute('hidden');
        trainingHighlightEl.style.display = 'flex';
      } else {
        trainingHighlightEl.setAttribute('hidden', '');
        trainingHighlightEl.style.display = 'none';
      }
    }
  };

  const submitJoin = (rawValue: string): void => {
    const parsed = parseJoinInput(rawValue, CODE_LENGTH);

    if (!parsed) {
      const trimmed = rawValue.trim();
      if (trimmed.length === 0) {
        deps.showToast(TOAST.lobby.joinNeedCode, 'error');
      } else {
        deps.showToast(toastJoinInvalidCode(CODE_LENGTH), 'error');
      }
      return;
    }

    deps.emit({
      type: 'join',
      code: parsed.code,
      playerToken: parsed.playerToken,
    });
  };

  const bindScenarioList = () => {
    const createScenarioButton = (
      key: (typeof LOBBY_SCENARIO_DISPLAY_ORDER)[number],
    ): HTMLButtonElement => {
      const def = SCENARIOS[key];
      const btn = document.createElement('button');
      btn.className = 'btn btn-scenario';
      btn.dataset.scenario = key;

      const tags = (def.tags ?? [])
        .map((tag) => `<span class="scenario-tag">${tag}</span>`)
        .join('');

      const lobbyMeta = def.lobbyMeta;
      const hookHtml = lobbyMeta?.hook
        ? `<div class="scenario-hook">${lobbyMeta.hook}</div>`
        : '';
      const metaBits: string[] = [];
      if (lobbyMeta?.beginnerFriendly) {
        metaBits.push('Beginner-friendly');
      }
      if (lobbyMeta?.length) {
        metaBits.push(
          lobbyMeta.length === 'short'
            ? 'Short match'
            : lobbyMeta.length === 'medium'
              ? 'Medium length'
              : 'Long match',
        );
      }
      if (lobbyMeta?.complexity) {
        metaBits.push(
          lobbyMeta.complexity === 'low'
            ? 'Low complexity'
            : lobbyMeta.complexity === 'high'
              ? 'High complexity'
              : 'Moderate complexity',
        );
      }
      if (lobbyMeta?.mechanics?.length) {
        metaBits.push(lobbyMeta.mechanics.join(', '));
      }
      const metaHtml =
        metaBits.length > 0
          ? `<div class="scenario-meta">${metaBits.join(' · ')}</div>`
          : '';

      setTrustedHTML(
        btn,
        `<div class="scenario-name">${def.name}${tags}</div>${hookHtml}` +
          `<div class="scenario-desc">${def.description}</div>${metaHtml}`,
      );
      btn.setAttribute(
        'aria-label',
        lobbyMeta?.hook ? `${def.name}: ${lobbyMeta.hook}` : def.name,
      );

      return btn;
    };

    const createScenarioCardItem = (
      key: (typeof LOBBY_SCENARIO_DISPLAY_ORDER)[number],
    ): HTMLElement => {
      const btn = createScenarioButton(key);
      const sides = ASYMMETRIC_SCENARIO_SIDES[key];
      if (!sides) {
        return btn;
      }

      const wrapper = el('div', { class: 'scenario-card-item' });
      wrapper.appendChild(btn);

      const def = SCENARIOS[key];
      const picker = el('div', { class: 'scenario-side-picker' });
      picker.dataset.aiOnly = 'true';
      picker.dataset.sideScenario = key;
      picker.setAttribute('role', 'radiogroup');
      picker.setAttribute('aria-label', `Choose side for ${def.name}`);
      picker.hidden = true;

      const label = el('span', {
        class: 'scenario-side-label',
        text: 'Play as',
      });
      picker.appendChild(label);

      const options: Array<{ value: 'random' | '0' | '1'; label: string }> = [
        { value: 'random', label: 'Random' },
        { value: '0', label: sides[0] },
        { value: '1', label: sides[1] },
      ];

      for (const option of options) {
        const sideBtn = el('button', {
          class: option.value === 'random' ? 'btn-side active' : 'btn-side',
          text: option.label,
        });
        sideBtn.setAttribute('type', 'button');
        sideBtn.dataset.side = option.value;
        sideBtn.dataset.sideScenario = key;
        sideBtn.setAttribute('role', 'radio');
        sideBtn.setAttribute(
          'aria-checked',
          option.value === 'random' ? 'true' : 'false',
        );
        sideBtn.tabIndex = option.value === 'random' ? 0 : -1;
        picker.appendChild(sideBtn);
      }

      wrapper.appendChild(picker);
      return wrapper;
    };

    const trainingSection = document.createElement('section');
    trainingSection.className = 'scenario-training';
    trainingSection.dataset.trainingOnly = 'true';
    trainingSection.setAttribute('aria-labelledby', 'trainingFlightTitle');

    const trainingBtn = document.createElement('button');
    trainingBtn.className = 'btn btn-scenario btn-training-flight';
    trainingBtn.dataset.trainingFlight = 'true';
    trainingBtn.setAttribute(
      'aria-label',
      'Training Flight: guided Easy mission, recommended for new pilots',
    );
    setTrustedHTML(
      trainingBtn,
      '<div class="scenario-recommendation">Recommended first mission</div>' +
        '<div id="trainingFlightTitle" class="scenario-name">Training Flight</div>' +
        '<div class="scenario-hook">Learn by flying, one step at a time.</div>' +
        '<div class="scenario-desc">A guided Easy Bi-Planetary match. Replays the flight tutorial from the beginning.</div>' +
        '<div class="scenario-meta">About 10 minutes · Movement basics · No fleet building</div>',
    );
    trainingSection.appendChild(trainingBtn);
    scenarioListEl.appendChild(trainingSection);

    const groupedKeys = new Set<string>();
    for (const group of SCENARIO_PROGRESSION) {
      const keys = LOBBY_SCENARIO_DISPLAY_ORDER.filter((key) =>
        group.scenarios.has(key),
      );
      if (keys.length === 0) continue;

      const section = document.createElement('section');
      section.className = 'scenario-group';
      section.dataset.progression = group.id;
      section.setAttribute('aria-labelledby', `scenarioGroup-${group.id}`);

      const heading = document.createElement('h3');
      heading.id = `scenarioGroup-${group.id}`;
      heading.className = 'scenario-group-title';
      heading.textContent = group.title;
      section.appendChild(heading);

      const description = document.createElement('p');
      description.className = 'scenario-group-description';
      description.textContent = group.description;
      section.appendChild(description);

      const cards = document.createElement('div');
      cards.className = 'scenario-group-cards';
      for (const key of keys) {
        groupedKeys.add(key);
        cards.appendChild(createScenarioCardItem(key));
      }
      section.appendChild(cards);
      scenarioListEl.appendChild(section);
    }

    // Preserve access if a new lobby scenario is added before its learning
    // stage is assigned.
    for (const key of LOBBY_SCENARIO_DISPLAY_ORDER) {
      if (!groupedKeys.has(key)) {
        scenarioListEl.appendChild(createScenarioCardItem(key));
      }
    }
  };

  const onMenuShown = (): void => {
    pendingAIGameSignal.value = false;
    refreshMenuState();
  };

  const hasClaimedCallsign = (): boolean => {
    const playerKey = deps.getPlayerKey();
    return deps.getPlayerName() !== buildDefaultUsername(playerKey);
  };

  const recoverySavedStorageKey = (playerKey: string): string =>
    `delta-v:recovery-code-saved:${playerKey}`;

  const hasSavedRecoveryCode = (): boolean => {
    const storageKey = recoverySavedStorageKey(deps.getPlayerKey());
    return ls?.getItem(storageKey) === '1';
  };

  const markRecoveryCodeSaved = (playerKey = deps.getPlayerKey()): void => {
    ls?.setItem(recoverySavedStorageKey(playerKey), '1');
  };

  const clearRecoveryCodeSaved = (playerKey: string): void => {
    ls?.removeItem(recoverySavedStorageKey(playerKey));
  };

  const withRecoveryNudge = (status: string): string =>
    hasClaimedCallsign() && !hasSavedRecoveryCode()
      ? `${status} · Save a recovery code to keep it.`
      : status;

  // True when the current URL will boot the client into a non-menu view
  // (spectator, live join, archived replay). In that case the menu is
  // never shown on initial load, so the best-effort rank lookup below
  // is a wasted request that surfaces as a /leaderboard/me 404 in the
  // Network tab for anonymous viewers.
  const isInitialMenuBoot = (): boolean => {
    try {
      const params = new URLSearchParams(window.location.search);
      return !params.has('code') && !params.has('archivedReplay');
    } catch {
      return true;
    }
  };

  const setMenuLoading = (
    loading: boolean,
    kind: 'create' | 'quickMatch' = 'create',
  ): void => {
    loadingSignal.value = loading ? kind : null;
  };

  // When the waiting screen clears (match starts, game ends, exit to
  // menu), drop every label to empty strings so stale pregame copy
  // ("Game Created", "Waiting for opponent...") never leaks into the
  // accessibility tree while the HUD is active.
  const blankWaitingCopy = (): WaitingScreenCopy => ({
    titleText: '',
    codeText: '',
    codeVariant: 'roomCode',
    statusText: '',
    scenarioText: null,
    showCopyActions: false,
    cancelActionLabel: null,
    quickMatchQueuedAtMs: null,
    officialBotPromptText: null,
    officialBotButtonLabel: null,
  });

  const setWaitingState = (state: WaitingScreenState | null): void => {
    waitingCopySignal.value = state
      ? buildWaitingScreenCopy(state)
      : blankWaitingCopy();
  };

  const dispose = (): void => {
    clearCopyResetTimers();
    scope.dispose();
  };

  bindScenarioList();
  refreshMenuState();
  playerNameInput.value = deps.getPlayerName();

  withScope(scope, () => {
    const selectScenarioSide = (
      scenarioKey: string,
      rawSide: string | undefined,
      group: Element | null,
    ): void => {
      const value: 'random' | PlayerId =
        rawSide === '0' ? 0 : rawSide === '1' ? 1 : 'random';
      selectedSideByScenario.set(scenarioKey, value);
      if (!group) return;
      const buttons = Array.from(
        group.querySelectorAll<HTMLElement>('.btn-side'),
      );
      for (const sideBtn of buttons) {
        const isActive = sideBtn.dataset.side === String(value);
        cls(sideBtn, 'active', isActive);
        sideBtn.setAttribute('aria-checked', isActive ? 'true' : 'false');
        sideBtn.tabIndex = isActive ? 0 : -1;
      }
    };

    listen(scenarioListEl, 'click', (event) => {
      const sideButton = (event.target as HTMLElement).closest<HTMLElement>(
        '.btn-side',
      );
      if (sideButton) {
        event.stopPropagation();
        const sideScenario = sideButton.dataset.sideScenario;
        if (sideScenario) {
          selectScenarioSide(
            sideScenario,
            sideButton.dataset.side,
            sideButton.closest('.scenario-side-picker'),
          );
        }
        return;
      }

      const button = (event.target as HTMLElement).closest<HTMLElement>(
        '.btn-scenario',
      );
      const trainingFlight = button?.dataset.trainingFlight === 'true';
      const scenario = button?.dataset.scenario;

      if (trainingFlight && pendingAIGameSignal.peek()) {
        pendingAIGameSignal.value = false;
        deps.emit({
          type: 'startSinglePlayer',
          scenario: 'biplanetary',
          difficulty: 'easy',
          training: true,
        });
        return;
      }

      if (!scenario) {
        return;
      }

      if (pendingAIGameSignal.peek()) {
        pendingAIGameSignal.value = false;
        const chosenSide = selectedSideByScenario.get(scenario);
        deps.emit({
          type: 'startSinglePlayer',
          scenario,
          difficulty: aiDifficultySignal.peek(),
          ...(chosenSide === 0 || chosenSide === 1
            ? { playerSide: chosenSide }
            : {}),
        });
        return;
      }

      deps.emit({
        type: 'selectScenario',
        scenario,
      });
    });

    listen(scenarioListEl, 'keydown', (event) => {
      const keyEvent = event as KeyboardEvent;
      const sideButton = (event.target as HTMLElement).closest<HTMLElement>(
        '.btn-side',
      );
      if (!sideButton) return;
      const picker = sideButton.closest('.scenario-side-picker');
      const scenarioKey = sideButton.dataset.sideScenario;
      if (!picker || !scenarioKey) return;
      const buttons = Array.from(
        picker.querySelectorAll<HTMLElement>('.btn-side'),
      );
      const currentIndex = buttons.indexOf(sideButton);
      if (currentIndex < 0) return;

      let nextIndex = -1;
      if (keyEvent.key === 'ArrowRight' || keyEvent.key === 'ArrowDown') {
        nextIndex = (currentIndex + 1) % buttons.length;
      } else if (keyEvent.key === 'ArrowLeft' || keyEvent.key === 'ArrowUp') {
        nextIndex = (currentIndex - 1 + buttons.length) % buttons.length;
      } else if (keyEvent.key === 'Home') {
        nextIndex = 0;
      } else if (keyEvent.key === 'End') {
        nextIndex = buttons.length - 1;
      }

      if (nextIndex >= 0) {
        keyEvent.preventDefault();
        const target = buttons[nextIndex];
        selectScenarioSide(scenarioKey, target.dataset.side, picker);
        target.focus();
      }
    });

    if (resumeMatchBtn) {
      listen(resumeMatchBtn, 'click', () => {
        deps.emit({ type: 'resumeLocalGame' });
      });
    }

    if (dismissResumeBtn) {
      listen(dismissResumeBtn, 'click', () => {
        deps.emit({ type: 'discardLocalGame' });
      });
    }

    if (trainingFlightMenuBtn) {
      listen(trainingFlightMenuBtn, 'click', () => {
        pendingAIGameSignal.value = false;
        deps.emit({
          type: 'startSinglePlayer',
          scenario: 'biplanetary',
          difficulty: 'easy',
          training: true,
        });
      });
    }

    listen(menuHowToPlayBtn, 'click', () => {
      deps.toggleHelpOverlay();
    });

    listen(createBtn, 'click', () => {
      deps.emit({ type: 'browseScenarios' });
      deps.showScenarioSelect();
    });

    listen(quickMatchBtn, 'click', () => {
      // Ensure quick-match players are claimed for leaderboard/match history
      // even if they never blur the callsign input first. Wait for the claim
      // before queueing so status and toasts reflect the response.
      const normalised = deps.setPlayerName(playerNameInput.value);
      playerNameInput.value = normalised;
      void (async () => {
        const result = await requestClaim(postClaim);
        applyClaimResult(result);
        if (shouldProceedToQuickMatchAfterClaim(result)) {
          deps.emit({ type: 'quickMatch' });
        }
      })();
    });

    listen(singlePlayerBtn, 'click', () => {
      pendingAIGameSignal.value = true;
      deps.emit({ type: 'browseScenarios' });
      deps.showScenarioSelect();
    });

    listen(backBtn, 'click', () => {
      deps.showMenu();
    });

    for (const btn of difficultyButtons) {
      listen(btn, 'click', (event) => {
        event.stopPropagation();
        const diff = btn.dataset.difficulty as AIDifficulty;
        selectDifficulty(diff);
      });
      listen(btn, 'keydown', (event) => {
        const keyEvent = event as KeyboardEvent;
        const groupRoot = btn.closest('[role="radiogroup"]');
        const groupButtons = groupRoot
          ? Array.from(
              groupRoot.querySelectorAll<HTMLElement>('.btn-difficulty'),
            )
          : difficultyButtons;
        const currentIndex = groupButtons.indexOf(btn);

        if (currentIndex < 0) return;

        if (keyEvent.key === 'ArrowRight' || keyEvent.key === 'ArrowDown') {
          keyEvent.preventDefault();
          focusDifficultyButtonInGroup(
            groupButtons,
            (currentIndex + 1) % groupButtons.length,
          );
          return;
        }

        if (keyEvent.key === 'ArrowLeft' || keyEvent.key === 'ArrowUp') {
          keyEvent.preventDefault();
          focusDifficultyButtonInGroup(
            groupButtons,
            (currentIndex - 1 + groupButtons.length) % groupButtons.length,
          );
          return;
        }

        if (keyEvent.key === 'Home') {
          keyEvent.preventDefault();
          focusDifficultyButtonInGroup(groupButtons, 0);
          return;
        }

        if (keyEvent.key === 'End') {
          keyEvent.preventDefault();
          focusDifficultyButtonInGroup(groupButtons, groupButtons.length - 1);
        }
      });
    }

    listen(joinBtn, 'click', () => {
      submitJoin(codeInputEl.value);
    });

    listen(codeInputEl, 'keydown', (event) => {
      if ((event as KeyboardEvent).key === 'Enter') {
        submitJoin((event.target as HTMLInputElement).value);
      }
    });

    listen(codeInputEl, 'input', () => {
      updateJoinButtonState();
    });

    const callsignStatusEl = document.getElementById('callsignStatus');
    const setCallsignStatus = (
      text: string,
      tone: 'info' | 'success' | 'error',
    ) => {
      if (!callsignStatusEl) return;
      callsignStatusEl.textContent = text;
      callsignStatusEl.className = `menu-profile-status status-${tone}`;
    };

    const fetchRankImpl = deps.fetchPlayerRank ?? fetchPlayerRank;
    const fetchRank: (opts: {
      playerKey: string;
    }) => ReturnType<typeof fetchPlayerRank> = (opts) =>
      fetchRankImpl({ ...opts, fetchImpl: defaultFetch });

    const formatRankText = (r: {
      rating: number;
      provisional: boolean;
      rank: number | null;
    }): string => {
      if (r.provisional) return `Rating ${r.rating} · provisional`;
      return r.rank === null
        ? `Rating ${r.rating}`
        : `Rating ${r.rating} · rank #${r.rank}`;
    };

    const refreshRank = () => {
      if (!hasClaimedCallsign()) {
        return;
      }

      const playerKey = deps.getPlayerKey();
      void fetchRank({ playerKey }).then((result) => {
        if (!result.ok) return;
        setCallsignStatus(
          withRecoveryNudge(formatRankText(result.player)),
          'info',
        );
      });
    };

    const requestClaim = async (
      postClaim: (opts: {
        playerKey: string;
        username: string;
      }) => Promise<ClaimNameResult>,
    ): Promise<ClaimNameResult> => {
      const username = deps.getPlayerName();
      const playerKey = deps.getPlayerKey();
      setCallsignStatus('Claiming…', 'info');
      return postClaim({ playerKey, username });
    };

    const applyClaimResult = (result: ClaimNameResult): void => {
      if (result.ok) {
        setCallsignStatus(
          withRecoveryNudge(`Claimed as ${result.player.username}`),
          'success',
        );
        // Follow up with the player's rank once the claim lands so
        // the status switches from "Claimed as X" to
        // "Rating N · rank #K" (or · provisional).
        refreshRank();
        return;
      }
      if (result.error === 'name_taken') {
        setCallsignStatus('Callsign is taken — try another.', 'error');
        return;
      }
      if (result.error === 'invalid_name') {
        setCallsignStatus(
          'Invalid callsign — use letters, numbers, spaces, _ or -.',
          'error',
        );
        return;
      }
      if (result.error === 'rate_limited') {
        setCallsignStatus('Too many changes — try again in a minute.', 'error');
        return;
      }
      if (
        result.error === 'network' ||
        result.error === 'unavailable' ||
        result.error === 'unknown'
      ) {
        setCallsignStatus('', 'info');
        deps.showToast(TOAST.lobby.claimCouldNotSaveOnline, 'info');
        return;
      }
    };

    const hideRecoveryPanel = (): void => {
      hide(recoveryPanel);
      hide(recoveryCodeBlock);
      hide(recoveryRestoreForm);
    };

    const showRecoveryCode = (recoveryCode: string): void => {
      text(recoveryCodeText, recoveryCode);
      show(recoveryPanel);
      show(recoveryCodeBlock);
      hide(recoveryRestoreForm);
    };

    const showRestoreForm = (): void => {
      recoveryCodeInput.value = '';
      show(recoveryPanel);
      hide(recoveryCodeBlock);
      show(recoveryRestoreForm);
      recoveryCodeInput.focus();
    };

    const mapIssueRecoveryError = (
      result: Exclude<IssueRecoveryCodeResult, { ok: true }>,
    ): string => {
      if (result.error === 'not_claimed') {
        return 'Claim callsign before saving a recovery code.';
      }
      if (result.error === 'rate_limited') {
        return 'Too many recovery attempts — try again in a minute.';
      }
      if (result.error === 'network' || result.error === 'unavailable') {
        return 'Recovery service unavailable — try again online.';
      }
      return 'Could not create a recovery code.';
    };

    const mapRestoreRecoveryError = (
      result: Exclude<RestoreRecoveryCodeResult, { ok: true }>,
    ): string => {
      if (result.error === 'invalid_code') {
        return 'Invalid recovery code.';
      }
      if (result.error === 'not_found') {
        return 'Recovery code not found.';
      }
      if (result.error === 'rate_limited') {
        return 'Too many recovery attempts — try again in a minute.';
      }
      if (result.error === 'network' || result.error === 'unavailable') {
        return 'Recovery service unavailable — try again online.';
      }
      return 'Could not restore callsign.';
    };

    const claimCurrentNameForRecovery = async (): Promise<boolean> => {
      const normalised = deps.setPlayerName(playerNameInput.value);
      playerNameInput.value = normalised;
      const result = await requestClaim(postClaim);
      if (result.ok) {
        return true;
      }
      applyClaimResult(result);
      return false;
    };

    const createRecoveryCode = async (): Promise<void> => {
      forgetConfirmSignal.value = false;
      recoveryBusySignal.value = true;
      try {
        const claimed = await claimCurrentNameForRecovery();
        if (!claimed) {
          return;
        }

        setCallsignStatus('Creating recovery code…', 'info');
        const result = await issueRecovery({ playerKey: deps.getPlayerKey() });
        if (result.ok) {
          markRecoveryCodeSaved();
          showRecoveryCode(result.recoveryCode);
          setCallsignStatus('Recovery code ready. Save it now.', 'success');
        } else {
          setCallsignStatus(mapIssueRecoveryError(result), 'error');
        }
      } finally {
        recoveryBusySignal.value = false;
      }
    };

    const restoreCallsign = async (): Promise<void> => {
      forgetConfirmSignal.value = false;
      recoveryBusySignal.value = true;
      try {
        setCallsignStatus('Restoring callsign…', 'info');
        const result = await restoreRecovery({
          recoveryCode: recoveryCodeInput.value,
        });
        if (!result.ok) {
          setCallsignStatus(mapRestoreRecoveryError(result), 'error');
          return;
        }

        const profile = restorePlayerIdentity(result.profile);
        playerNameInput.value = profile.username;
        markRecoveryCodeSaved(result.profile.playerKey);
        recoveryCodeInput.value = '';
        hideRecoveryPanel();
        setCallsignStatus(`Restored as ${profile.username}`, 'success');
        refreshRank();
      } finally {
        recoveryBusySignal.value = false;
      }
    };

    const forgetCallsign = async (): Promise<void> => {
      forgetConfirmSignal.value = false;
      recoveryBusySignal.value = true;
      const playerKey = deps.getPlayerKey();
      let revokeFailed = false;
      try {
        setCallsignStatus('Forgetting callsign…', 'info');
        const result = await revokeRecovery({ playerKey });
        revokeFailed = !result.ok;
      } catch {
        revokeFailed = true;
      } finally {
        clearRecoveryCodeSaved(playerKey);
        const profile = deps.resetPlayerIdentity();
        playerNameInput.value = profile.username;
        hideRecoveryPanel();
        recoveryBusySignal.value = false;
        setCallsignStatus(
          revokeFailed
            ? 'Local callsign cleared. Recovery revoke could not be confirmed.'
            : 'Local callsign cleared on this device.',
          revokeFailed ? 'error' : 'info',
        );
      }
    };

    let forgetConfirmTimer: number | null = null;

    const clearForgetConfirmTimer = (): void => {
      if (forgetConfirmTimer === null) {
        return;
      }
      window.clearTimeout(forgetConfirmTimer);
      forgetConfirmTimer = null;
    };

    const resetForgetConfirmation = (): void => {
      clearForgetConfirmTimer();
      forgetConfirmSignal.value = false;
    };

    const requestForgetCallsign = (): void => {
      if (forgetConfirmSignal.value) {
        resetForgetConfirmation();
        void forgetCallsign();
        return;
      }

      forgetConfirmSignal.value = true;
      setCallsignStatus(
        'Tap Forget my callsign again to clear this device.',
        'error',
      );
      clearForgetConfirmTimer();
      forgetConfirmTimer = window.setTimeout(() => {
        forgetConfirmTimer = null;
        forgetConfirmSignal.value = false;
      }, 3000);
    };

    registerDisposer(clearForgetConfirmTimer);

    const runClaim = (
      postClaim: (opts: {
        playerKey: string;
        username: string;
      }) => Promise<ClaimNameResult>,
    ): void => {
      void requestClaim(postClaim).then(applyClaimResult);
    };

    const shouldProceedToQuickMatchAfterClaim = (
      result: ClaimNameResult,
    ): boolean =>
      result.ok ||
      result.error === 'network' ||
      result.error === 'unavailable' ||
      result.error === 'unknown';

    // Returning visitors see their "Rating · rank" hint without having
    // to re-claim first. Skipped on URL boots that go straight into a
    // game view (spectator/join/archived replay) so the /leaderboard/me
    // 404 for anonymous viewers stops polluting the Network tab in a
    // clean session. Failure is silent either way.
    if (isInitialMenuBoot()) {
      refreshRank();
    }

    const commitPlayerName = () => {
      const prior = deps.getPlayerName();
      const normalised = deps.setPlayerName(playerNameInput.value);
      playerNameInput.value = normalised;
      // Only POST when the value actually changed or the status is
      // empty (first interaction).
      if (normalised === prior && callsignStatusEl?.textContent) {
        return;
      }
      runClaim(postClaim);
    };

    listen(playerNameInput, 'blur', () => {
      commitPlayerName();
    });

    listen(playerNameInput, 'keydown', (event) => {
      if ((event as KeyboardEvent).key === 'Enter') {
        playerNameInput.blur();
      }
    });

    listen(saveRecoveryCodeBtn, 'click', () => {
      void createRecoveryCode();
    });

    listen(restoreCallsignBtn, 'click', () => {
      resetForgetConfirmation();
      showRestoreForm();
    });

    listen(submitRecoveryCodeBtn, 'click', () => {
      void restoreCallsign();
    });

    listen(recoveryCodeInput, 'keydown', (event) => {
      if ((event as KeyboardEvent).key === 'Enter') {
        void restoreCallsign();
      }
    });

    listen(copyRecoveryCodeBtn, 'click', () => {
      const code = recoveryCodeText.textContent ?? '';
      const copyText =
        deps.copyText ??
        ((text: string) => navigator.clipboard?.writeText(text));
      void copyText(code)
        ?.then(() => setCallsignStatus('Recovery code copied.', 'success'))
        .catch(() => {});
    });

    listen(forgetCallsignBtn, 'click', () => {
      requestForgetCallsign();
    });

    hideRecoveryPanel();

    updateJoinButtonState();

    listen(copyBtn, 'click', () => {
      const code = gameCodeEl.textContent ?? '';
      const url = `${window.location.origin}/?code=${code}`;
      const copyText =
        deps.copyText ??
        ((text: string) => navigator.clipboard?.writeText(text));
      const copyPromise = copyText(url);

      void copyPromise
        ?.then(() => {
          copyButtonTextSignal.value = 'Copied!';
          clearCopyLinkResetTimer();
          copyLinkResetTimer = window.setTimeout(() => {
            copyButtonTextSignal.value = 'Copy Link';
            copyLinkResetTimer = null;
          }, 2000);
        })
        .catch(() => {});
    });

    listen(copySpectateBtn, 'click', () => {
      const code = gameCodeEl.textContent ?? '';
      const url = `${window.location.origin}/?code=${code}&viewer=spectator`;
      const copyText =
        deps.copyText ?? ((t: string) => navigator.clipboard?.writeText(t));
      const copyPromise = copyText(url);

      void copyPromise
        ?.then(() => {
          copySpectateTextSignal.value = 'Copied!';
          clearCopySpectateResetTimer();
          copySpectateResetTimer = window.setTimeout(() => {
            copySpectateTextSignal.value = 'Copy Observer Link (view-only)';
            copySpectateResetTimer = null;
          }, 2000);
        })
        .catch(() => {});
    });

    effect(() => {
      const loadingKind = loadingSignal.value;
      const loading = loadingKind !== null;
      const online = deps.onlineSignal?.value ?? true;
      const recoveryBusy = recoveryBusySignal.value;
      createBtn.disabled = loading || !online;
      quickMatchBtn.disabled = loading || !online;
      codeInputEl.disabled = loading || !online;
      joinBtn.disabled =
        loading || !online || !isJoinInputValid(codeInputEl.value);
      saveRecoveryCodeBtn.disabled = loading || !online || recoveryBusy;
      restoreCallsignBtn.disabled = loading || !online || recoveryBusy;
      forgetCallsignBtn.disabled = loading || !online || recoveryBusy;
      recoveryCodeInput.disabled = loading || !online || recoveryBusy;
      submitRecoveryCodeBtn.disabled = loading || !online || recoveryBusy;
      copyRecoveryCodeBtn.disabled = loading || !online || recoveryBusy;
      text(
        forgetCallsignBtn,
        forgetConfirmSignal.value ? 'Confirm forget' : 'Forget my callsign',
      );
      text(
        createBtn,
        loadingKind === 'create' ? 'CREATING...' : 'Create Private Match',
      );
      text(
        quickMatchBtn,
        loadingKind === 'quickMatch' ? 'SEARCHING...' : 'Quick Match',
      );

      const onlineOnlyLinks = Array.from(
        document.querySelectorAll<HTMLElement>('.menu-online-only'),
      );
      for (const link of onlineOnlyLinks) {
        if (online) {
          link.removeAttribute('aria-disabled');
          link.removeAttribute('tabindex');
          link.style.pointerEvents = '';
          link.style.opacity = '';
          link.removeAttribute('title');
        } else {
          link.setAttribute('aria-disabled', 'true');
          link.setAttribute('tabindex', '-1');
          link.style.pointerEvents = 'none';
          link.style.opacity = '0.4';
          link.setAttribute('title', 'Unavailable while offline');
        }
      }

      const offlineBanner = document.getElementById('menuOfflineBanner');
      if (offlineBanner) {
        if (online) {
          offlineBanner.setAttribute('hidden', '');
        } else {
          offlineBanner.removeAttribute('hidden');
        }
      }
    });

    effect(() => {
      const diff = aiDifficultySignal.value;

      for (const btn of difficultyButtons) {
        const on = btn.dataset.difficulty === diff;
        cls(btn, 'active', on);
        btn.setAttribute('aria-checked', on ? 'true' : 'false');
        btn.tabIndex = on ? 0 : -1;
      }
    });

    effect(() => {
      const isAI = pendingAIGameSignal.value;
      const trainingSection = scenarioListEl.querySelector<HTMLElement>(
        '[data-training-only="true"]',
      );
      if (trainingSection) {
        trainingSection.hidden = !isAI;
      }
      if (scenarioAiControlsEl) {
        scenarioAiControlsEl.hidden = !isAI;
        scenarioAiControlsEl.style.display = isAI ? 'flex' : 'none';
      }
      const aiOnlyControls = Array.from(
        scenarioListEl.querySelectorAll<HTMLElement>('[data-ai-only="true"]'),
      );
      for (const control of aiOnlyControls) {
        control.hidden = !isAI;
      }
    });

    effect(() => {
      const q = waitingCopySignal.value.quickMatchQueuedAtMs;
      if (q == null) {
        return;
      }
      const id = window.setInterval(() => {
        queueElapsedTick.update((n) => n + 1);
      }, 1000);
      registerDisposer(() => window.clearInterval(id));
    });

    effect(() => {
      const copy = waitingCopySignal.value;

      text(waitingTitleEl, copy.titleText);
      text(gameCodeEl, copy.codeText);
      gameCodeEl.dataset.variant = copy.codeVariant;
      const rawCode = copy.codeText.trim();
      if (copy.codeVariant === 'statusWord') {
        gameCodeEl.setAttribute(
          'aria-label',
          rawCode === 'SEARCHING'
            ? 'Searching for an opponent'
            : `Status: ${copy.codeText}`,
        );
      } else if (rawCode === '' || rawCode === '...') {
        gameCodeEl.removeAttribute('aria-label');
      } else if (/^[A-Za-z0-9]{5}$/.test(rawCode)) {
        const spelled = rawCode.toUpperCase().split('').join(' ');
        gameCodeEl.setAttribute('aria-label', `Game code: ${spelled}`);
      } else {
        gameCodeEl.setAttribute('aria-label', `Game code: ${copy.codeText}`);
      }
      const queuedAt = copy.quickMatchQueuedAtMs;
      queueElapsedTick.value;
      if (queuedAt != null) {
        const elapsed = Math.max(0, Math.floor((Date.now() - queuedAt) / 1000));
        text(waitingStatusEl, `${copy.statusText} · ${elapsed}s`);
      } else {
        text(waitingStatusEl, copy.statusText);
      }

      if (copy.scenarioText) {
        text(waitingScenarioEl, copy.scenarioText);
        show(waitingScenarioEl);
      } else {
        hide(waitingScenarioEl);
      }

      if (copy.showCopyActions) {
        show(copyBtn, 'inline-flex');
        show(copySpectateBtn, 'inline-flex');
        if (waitingShareHintEl) {
          waitingShareHintEl.removeAttribute('hidden');
          waitingShareHintEl.style.display =
            waitingShareHintEl.tagName === 'P' ? 'block' : '';
        }
      } else {
        hide(copyBtn);
        hide(copySpectateBtn);
        if (waitingShareHintEl) {
          waitingShareHintEl.setAttribute('hidden', '');
          waitingShareHintEl.style.display = 'none';
        }
      }

      if (copy.cancelActionLabel) {
        text(cancelWaitingBtn, copy.cancelActionLabel);
        show(cancelWaitingBtn, 'inline-flex');
      } else {
        hide(cancelWaitingBtn);
      }

      if (officialBotOfferEl) {
        if (copy.officialBotPromptText) {
          if (officialBotOfferTextEl) {
            text(officialBotOfferTextEl, copy.officialBotPromptText);
          }
          officialBotOfferEl.removeAttribute('hidden');
          officialBotOfferEl.style.display = '';
          if (officialBotAcceptBtn) {
            if (copy.officialBotButtonLabel) {
              text(officialBotAcceptBtn, copy.officialBotButtonLabel);
              officialBotAcceptBtn.removeAttribute('hidden');
              officialBotAcceptBtn.style.display = '';
            } else {
              officialBotAcceptBtn.setAttribute('hidden', '');
              officialBotAcceptBtn.style.display = 'none';
            }
          }
        } else {
          officialBotOfferEl.setAttribute('hidden', '');
          officialBotOfferEl.style.display = 'none';
          if (officialBotAcceptBtn) {
            officialBotAcceptBtn.setAttribute('hidden', '');
            officialBotAcceptBtn.style.display = 'none';
          }
        }
      }
    });

    listen(cancelWaitingBtn, 'click', () => {
      deps.emit({ type: 'cancelQuickMatch' });
      deps.showMenu();
    });

    if (officialBotAcceptBtn) {
      listen(officialBotAcceptBtn, 'click', () => {
        deps.emit({ type: 'acceptOfficialBotMatch' });
      });
    }

    text(copyBtn, copyButtonTextSignal);
    text(copySpectateBtn, copySpectateTextSignal);
  });

  const selectCodeInput = (): void => {
    codeInputEl.select();
  };

  return {
    onMenuShown,
    refreshMenuState,
    getAIDifficulty: () => aiDifficultySignal.peek(),
    setMenuLoading,
    setWaitingState,
    selectCodeInput,
    dispose,
  };
};
