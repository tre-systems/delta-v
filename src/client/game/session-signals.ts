import { hexKey } from '../../shared/hex';
import type {
  GameState,
  Phase,
  PlayerId,
  SolarSystemMap,
} from '../../shared/types/domain';
import {
  computed,
  createDisposalScope,
  type Dispose,
  effect,
  type ReadonlySignal,
} from '../reactive';
import type { WaitingScreenState } from '../ui/screens';
import type { ShipListSideContext } from '../ui/ship-list-view';
import { deriveHudViewModel } from './hud-view-model';
import {
  type ClientState,
  deriveInteractionMode,
  type InteractionMode,
} from './phase';
import { getSelectedShip } from './selection';
import type { ClientSession } from './session-model';
import type { HudViewModel } from './types';

export type SessionCombatButtonsUI = {
  showAttackButton: (visible: boolean) => void;
  showFireButton: (visible: boolean) => void;
};

export type SessionHudConsumer = {
  updateHUD: (precomputedHud?: HudViewModel) => void;
};

export type SessionFleetPanelUI = {
  updateFleetStatus: (status: string, ariaLabel?: string) => void;
  updateShipList: (
    ships: GameState['ships'],
    selectedId: string | null,
    burns: Map<string, number | null>,
    sideContext?: ShipListSideContext | null,
  ) => void;
};

export type SessionIdentityConsumers = {
  renderer: { setPlayerId: (id: PlayerId | -1) => void };
  ui: { setPlayerId: (id: PlayerId | -1) => void };
};

export type SessionWaitingScreenUI = {
  setWaitingState: (state: WaitingScreenState | null) => void;
};

export type SessionLatencyUI = {
  updateLatency: (latencyMs: number | null) => void;
};

export type SessionLogisticsPanelUI = {
  renderLogisticsPanel: (state: ClientSession['logisticsState']) => void;
};

export type SessionGameStateRenderer = {
  setGameState: (state: GameState | null) => void;
};

export type SessionInteractionUI = {
  bindClientStateSignal: (signal: ReadonlySignal<ClientState>) => void;
};

export type SessionPhaseAlertOverlay = {
  showPhaseAlert: (phase: string, isMyTurn: boolean) => void;
};

export type SessionPlanningEffectsUI = SessionCombatButtonsUI &
  SessionFleetPanelUI;

export type SessionPlanningEffectsSession = Pick<
  ClientSession,
  'gameStateSignal' | 'stateSignal' | 'planningState' | 'playerIdSignal'
>;

export type SessionIdentityPlayerId = PlayerId | -1;

const PHASE_ALERT_MODES = new Set<InteractionMode>([
  'astrogation',
  'ordnance',
  'logistics',
  'combat',
]);

const clientPlayPhaseToGamePhase = (clientState: ClientState): Phase | null => {
  switch (clientState) {
    case 'playing_astrogation':
      return 'astrogation';
    case 'playing_ordnance':
      return 'ordnance';
    case 'playing_logistics':
      return 'logistics';
    case 'playing_combat':
      return 'combat';
    default:
      return null;
  }
};

/**
 * Shared reactive HudViewModel computed once per state/planning revision
 * instead of re-deriving separately for HUD chrome, combat buttons, and fleet list.
 */
export const createSessionHudViewModelSignal = (
  session: Pick<
    ClientSession,
    'gameStateSignal' | 'playerIdSignal' | 'planningState'
  >,
  map?: SolarSystemMap,
): ReadonlySignal<HudViewModel | null> =>
  computed(() => {
    const gameState = session.gameStateSignal.value;
    const playerId = session.playerIdSignal.value;
    session.planningState.revisionSignal?.value;

    return gameState
      ? deriveHudViewModel(gameState, playerId, session.planningState, map)
      : null;
  });

export const attachSessionPlanningSelectionEffect = (
  session: Pick<
    ClientSession,
    'gameStateSignal' | 'stateSignal' | 'planningState' | 'playerIdSignal'
  >,
): Dispose =>
  effect(() => {
    session.stateSignal.value;
    const gameState = session.gameStateSignal.value;
    const playerId = session.playerIdSignal.value;
    const planning = session.planningState;

    planning.revisionSignal?.value;

    if (!gameState) {
      if (planning.selectedShipId !== null) {
        planning.setSelectedShipId(null);
      }
      return;
    }

    const selectedShip = getSelectedShip(
      gameState,
      playerId,
      planning.selectedShipId,
    );
    const selectedId = selectedShip?.id ?? null;

    if (selectedId === planning.selectedShipId) {
      return;
    }

    if (!selectedShip) {
      planning.setSelectedShipId(null);
      return;
    }

    planning.selectShip(selectedShip.id, hexKey(selectedShip.position));
  });

export const attachSessionCombatButtonsEffect = (
  session: Pick<
    ClientSession,
    'stateSignal' | 'gameStateSignal' | 'playerIdSignal' | 'planningState'
  >,
  ui: SessionCombatButtonsUI,
  hudViewModelSignal?: ReadonlySignal<HudViewModel | null>,
): Dispose => {
  const hudSignal =
    hudViewModelSignal ?? createSessionHudViewModelSignal(session);

  return effect(() => {
    const isCombatMode =
      deriveInteractionMode(session.stateSignal.value) === 'combat';
    const playerId = session.playerIdSignal.value;
    session.planningState.revisionSignal?.value;
    const hud = hudSignal.value;

    const hasTarget = session.planningState.combatTargetId !== null;
    const attackImpossible =
      isCombatMode && hud !== null && playerId >= 0
        ? hud.combatAttackImpossible
        : false;
    const hasSelection = session.planningState.selectedShipId !== null;
    ui.showAttackButton(isCombatMode && hasTarget && !attackImpossible);
    ui.showFireButton(isCombatMode && (hasTarget || hasSelection));
  });
};

export const attachSessionHudEffect = (
  session: Pick<
    ClientSession,
    'gameStateSignal' | 'stateSignal' | 'planningState' | 'playerIdSignal'
  >,
  hud: SessionHudConsumer,
  hudViewModelSignal?: ReadonlySignal<HudViewModel | null>,
): Dispose =>
  effect(() => {
    session.stateSignal.value;
    if (hudViewModelSignal) {
      const vm = hudViewModelSignal.value;
      if (vm) {
        hud.updateHUD(vm);
      } else {
        hud.updateHUD();
      }
      return;
    }
    session.gameStateSignal.value;
    session.playerIdSignal.value;
    session.planningState.revisionSignal?.value;
    hud.updateHUD();
  });

export const attachSessionFleetPanelEffect = (
  session: Pick<
    ClientSession,
    'gameStateSignal' | 'playerIdSignal' | 'planningState'
  >,
  ui: SessionFleetPanelUI,
  hudViewModelSignal?: ReadonlySignal<HudViewModel | null>,
): Dispose => {
  const hudSignal =
    hudViewModelSignal ?? createSessionHudViewModelSignal(session);

  return effect(() => {
    const gameState = session.gameStateSignal.value;
    const playerId = session.playerIdSignal.value;
    const hud = hudSignal.value;

    if (!gameState || !hud) {
      ui.updateFleetStatus('');
      ui.updateShipList([], null, new Map<string, number | null>(), null);
      return;
    }

    const sideContext: ShipListSideContext | null =
      (playerId as number) < 0
        ? { viewerId: playerId, activePlayer: gameState.activePlayer }
        : null;

    ui.updateFleetStatus(hud.fleetStatus, hud.fleetStatusAriaLabel);
    ui.updateShipList(
      hud.myShips,
      hud.selectedId,
      session.planningState.burns,
      sideContext,
    );
  });
};

export const attachSessionPlayerIdentityEffect = (
  session: Pick<ClientSession, 'playerIdSignal'>,
  deps: SessionIdentityConsumers,
): Dispose =>
  effect(() => {
    const playerId = session.playerIdSignal.value;

    deps.renderer.setPlayerId(playerId);
    deps.ui.setPlayerId(playerId);
  });

export const attachSessionWaitingScreenEffect = (
  session: Pick<ClientSession, 'stateSignal' | 'waitingScreenStateSignal'>,
  ui: SessionWaitingScreenUI,
): Dispose =>
  effect(() => {
    const state = session.stateSignal.value;

    ui.setWaitingState(
      deriveInteractionMode(state) === 'waiting'
        ? session.waitingScreenStateSignal.value
        : null,
    );
  });

export const attachSessionLatencyEffect = (
  session: Pick<ClientSession, 'latencyMsSignal' | 'isLocalGameSignal'>,
  ui: SessionLatencyUI,
): Dispose =>
  effect(() => {
    const latencyMs = session.latencyMsSignal.value;
    const isLocalGame = session.isLocalGameSignal.value;

    ui.updateLatency(!isLocalGame && latencyMs >= 0 ? latencyMs : null);
  });

export const attachSessionLogisticsPanelEffect = (
  session: Pick<ClientSession, 'logisticsStateSignal'>,
  ui: SessionLogisticsPanelUI,
): Dispose =>
  effect(() => {
    ui.renderLogisticsPanel(session.logisticsStateSignal.value);
  });

export const attachRendererGameStateEffect = (
  session: Pick<ClientSession, 'gameStateSignal'>,
  renderer: SessionGameStateRenderer,
): Dispose =>
  effect(() => {
    renderer.setGameState(session.gameStateSignal.value);
  });

export const attachSessionPhaseAlertEffect = (
  session: Pick<
    ClientSession,
    'stateSignal' | 'gameStateSignal' | 'playerIdSignal' | 'onboardingEntry'
  >,
  overlay: SessionPhaseAlertOverlay,
): Dispose => {
  let lastAlertKey = '';

  return effect(() => {
    const clientState = session.stateSignal.value;
    const gameState = session.gameStateSignal.value;
    const playerId = session.playerIdSignal.value;
    const mode = deriveInteractionMode(clientState);
    const uiPhase = clientPlayPhaseToGamePhase(clientState);

    if (session.onboardingEntry === 'training') {
      lastAlertKey = '';
      return;
    }

    if (!PHASE_ALERT_MODES.has(mode) || uiPhase === null) {
      lastAlertKey = '';
      return;
    }

    if (!gameState || playerId < 0) {
      lastAlertKey = '';
      return;
    }

    if (gameState.phase !== uiPhase) {
      return;
    }

    const alertKey = `${uiPhase}:${gameState.turnNumber}:${gameState.activePlayer}`;
    if (alertKey === lastAlertKey) {
      return;
    }

    lastAlertKey = alertKey;
    overlay.showPhaseAlert(uiPhase, gameState.activePlayer === playerId);
  });
};

type MainSessionEffectsDeps = {
  renderer: SessionIdentityConsumers['renderer'] & SessionGameStateRenderer;
  ui: SessionIdentityConsumers['ui'] &
    SessionCombatButtonsUI &
    SessionWaitingScreenUI &
    SessionLatencyUI &
    SessionFleetPanelUI &
    SessionInteractionUI & {
      overlay: SessionPhaseAlertOverlay;
    };
  hud: SessionHudConsumer;
  logistics: SessionLogisticsPanelUI;
  map?: SolarSystemMap;
};

/**
 * Composes the main client's reactive session effects so the composition root
 * can attach the session -> renderer/UI/HUD pipelines as one lifecycle unit.
 */
export const attachMainSessionEffects = (
  session: ClientSession,
  deps: MainSessionEffectsDeps,
): Dispose => {
  const scope = createDisposalScope();
  const hudViewModelSignal = createSessionHudViewModelSignal(session, deps.map);

  scope.add(attachSessionPlanningSelectionEffect(session));
  scope.add(
    attachSessionPlayerIdentityEffect(session, {
      renderer: deps.renderer,
      ui: deps.ui,
    }),
  );
  scope.add(
    attachSessionCombatButtonsEffect(session, deps.ui, hudViewModelSignal),
  );
  scope.add(
    attachSessionFleetPanelEffect(session, deps.ui, hudViewModelSignal),
  );
  scope.add(attachSessionHudEffect(session, deps.hud, hudViewModelSignal));
  scope.add(attachSessionWaitingScreenEffect(session, deps.ui));
  scope.add(attachSessionLatencyEffect(session, deps.ui));
  scope.add(attachSessionLogisticsPanelEffect(session, deps.logistics));
  scope.add(attachRendererGameStateEffect(session, deps.renderer));
  scope.add(attachSessionPhaseAlertEffect(session, deps.ui.overlay));
  deps.ui.bindClientStateSignal(session.stateSignal);

  return () => scope.dispose();
};
