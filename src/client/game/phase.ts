import { must } from '../../shared/assert';
import { computeCourse } from '../../shared/movement';
import type {
  GameState,
  PlayerId,
  SolarSystemMap,
} from '../../shared/types/domain';
import { playPhaseChange } from '../audio';
import { batch } from '../reactive';
import { hasOwnedPendingAsteroidHazards } from './local';
import { createLogisticsStore } from './logistics-store';
import { getFirstOrdnanceActionableShipId } from './ordnance';
import type { PlanningPhase } from './planning';
import type { ClientSessionStateTransitionContext } from './session-model';
import type { TurnTelemetryContext } from './turn-telemetry';

export type ClientState =
  | 'menu'
  | 'connecting'
  | 'waitingForOpponent'
  | 'playing_fleetBuilding'
  | 'playing_astrogation'
  | 'playing_ordnance'
  | 'playing_logistics'
  | 'playing_combat'
  | 'playing_movementAnim'
  | 'playing_opponentTurn'
  | 'gameOver';

export type InteractionMode =
  | 'menu'
  | 'waiting'
  | 'fleetBuilding'
  | 'astrogation'
  | 'ordnance'
  | 'logistics'
  | 'combat'
  | 'animating'
  | 'opponentTurn'
  | 'gameOver';

export const deriveInteractionMode = (state: ClientState): InteractionMode => {
  switch (state) {
    case 'menu':
      return 'menu';
    case 'connecting':
    case 'waitingForOpponent':
      return 'waiting';
    case 'playing_fleetBuilding':
      return 'fleetBuilding';
    case 'playing_astrogation':
      return 'astrogation';
    case 'playing_ordnance':
      return 'ordnance';
    case 'playing_logistics':
      return 'logistics';
    case 'playing_combat':
      return 'combat';
    case 'playing_movementAnim':
      return 'animating';
    case 'playing_opponentTurn':
      return 'opponentTurn';
    case 'gameOver':
      return 'gameOver';
    default: {
      const _exhaustive: never = state;
      return _exhaustive;
    }
  }
};

export interface PhaseTransitionPlan {
  nextState: ClientState | null;
  banner: string | null;
  playPhaseSound: boolean;
  beginCombatPhase: boolean;
  runLocalAI: boolean;
  turnLogNumber: number | null;
  turnLogPlayerLabel: string | null;
}

type ActiveTurnPhase = Extract<
  GameState['phase'],
  'astrogation' | 'ordnance' | 'logistics' | 'combat'
>;

const ACTIVE_TURN_PLANS: Record<
  ActiveTurnPhase,
  { nextState: ClientState; banner: string }
> = {
  astrogation: { nextState: 'playing_astrogation', banner: 'YOUR TURN' },
  ordnance: { nextState: 'playing_ordnance', banner: 'ORDNANCE' },
  logistics: { nextState: 'playing_logistics', banner: 'LOGISTICS' },
  combat: { nextState: 'playing_combat', banner: 'COMBAT' },
};

export const derivePhaseTransition = (
  state: GameState,
  playerId: number,
  lastLoggedTurn: number,
  isLocalGame: boolean,
  lastLoggedActivePlayer: number | null = null,
): PhaseTransitionPlan => {
  const isPlayableTurnPhase =
    state.phase === 'astrogation' ||
    state.phase === 'ordnance' ||
    state.phase === 'logistics' ||
    state.phase === 'combat';
  const shouldLogTurn =
    (state.phase === 'astrogation' && state.turnNumber !== lastLoggedTurn) ||
    (isPlayableTurnPhase &&
      lastLoggedActivePlayer !== null &&
      state.activePlayer !== lastLoggedActivePlayer);
  const turnLogNumber = shouldLogTurn ? state.turnNumber : null;

  if (playerId < 0) {
    const turnLogPlayerLabel = shouldLogTurn
      ? `Player ${state.activePlayer + 1}`
      : null;
    return {
      nextState:
        state.phase === 'fleetBuilding'
          ? 'playing_fleetBuilding'
          : 'playing_opponentTurn',
      banner: null,
      playPhaseSound: false,
      beginCombatPhase: false,
      runLocalAI: false,
      turnLogNumber,
      turnLogPlayerLabel,
    };
  }

  const turnLogPlayerLabel = shouldLogTurn
    ? state.activePlayer === playerId
      ? 'You'
      : 'Opponent'
    : null;

  if (state.phase === 'fleetBuilding') {
    return {
      nextState: state.players[playerId].ready ? null : 'playing_fleetBuilding',
      banner: null,
      playPhaseSound: false,
      beginCombatPhase: false,
      runLocalAI: false,
      turnLogNumber,
      turnLogPlayerLabel,
    };
  }

  const isMyTurn = state.activePlayer === playerId;

  if (isMyTurn) {
    if (
      state.phase === 'combat' &&
      hasOwnedPendingAsteroidHazards(state, playerId)
    ) {
      return {
        nextState: null,
        banner: null,
        playPhaseSound: false,
        beginCombatPhase: true,
        runLocalAI: false,
        turnLogNumber,
        turnLogPlayerLabel,
      };
    }

    const activeTurnPlan = ACTIVE_TURN_PLANS[state.phase as ActiveTurnPhase];
    if (activeTurnPlan) {
      return {
        nextState: activeTurnPlan.nextState,
        banner: activeTurnPlan.banner,
        playPhaseSound: true,
        beginCombatPhase: false,
        runLocalAI: false,
        turnLogNumber,
        turnLogPlayerLabel,
      };
    }
  }

  return {
    nextState: 'playing_opponentTurn',
    banner: null,
    playPhaseSound: false,
    beginCombatPhase: false,
    runLocalAI: isLocalGame && state.activePlayer !== playerId,
    turnLogNumber,
    turnLogPlayerLabel,
  };
};

export interface PhaseControllerDeps {
  gameState: GameState | null;
  currentState: ClientState;
  playerId: PlayerId;
  lastLoggedTurn: number;
  lastLoggedActivePlayer?: number | null;
  isLocalGame: boolean;
  scenario: string;
  onboardingEntry?: TurnTelemetryContext['onboardingEntry'];
  onTurnLogged: (turnNumber: number, context: TurnTelemetryContext) => void;
  logTurn: (turnNumber: number, playerLabel: string) => void;
  beginCombat: () => void;
  setState: (state: ClientState) => void;
  runLocalAI: () => void;
  playPhaseSound?: () => void;
}

export const transitionClientPhase = (deps: PhaseControllerDeps): void => {
  if (!deps.gameState || deps.gameState.phase === 'gameOver') {
    return;
  }

  const transition = derivePhaseTransition(
    deps.gameState,
    deps.playerId,
    deps.lastLoggedTurn,
    deps.isLocalGame,
    deps.lastLoggedActivePlayer ?? null,
  );

  if (transition.turnLogNumber !== null && transition.turnLogPlayerLabel) {
    deps.onTurnLogged(transition.turnLogNumber, {
      scenario: deps.scenario,
      isLocalGame: deps.isLocalGame,
      onboardingEntry: deps.onboardingEntry,
    });
    deps.logTurn(transition.turnLogNumber, transition.turnLogPlayerLabel);
  }

  if (transition.beginCombatPhase) {
    deps.beginCombat();
    return;
  }

  if (!transition.nextState) {
    return;
  }

  if (transition.nextState === deps.currentState) {
    return;
  }

  deps.setState(transition.nextState);

  if (transition.playPhaseSound) {
    (deps.playPhaseSound ?? playPhaseChange)();
  }

  if (transition.runLocalAI) {
    deps.runLocalAI();
  }
};

export interface PlanningPhaseEntry {
  phase: PlanningPhase;
  selectedShipId: string | null;
}

export interface ClientStateEntryPlan {
  stopTurnTimer: boolean;
  startTurnTimer: boolean;
  hideTutorial: boolean;
  resetCamera: boolean;
  frameOnShips: boolean;
  planningPhaseEntry: PlanningPhaseEntry | null;
  autoSkipCombatIfNoTargets: boolean;
  tutorialPhase: 'astrogation' | 'ordnance' | 'combat' | null;
}

const getFirstActionableShipId = (
  gameState: GameState | null,
  playerId: PlayerId | -1,
): string | null => {
  if (playerId < 0) return null;
  if (!gameState) return null;
  const actionable = gameState.ships.find(
    (ship) =>
      ship.owner === playerId &&
      ship.lifecycle !== 'destroyed' &&
      ship.damage.disabledTurns === 0,
  );
  return actionable?.id ?? null;
};

const BASE_ENTRY_PLAN: ClientStateEntryPlan = {
  stopTurnTimer: false,
  startTurnTimer: false,
  hideTutorial: false,
  resetCamera: false,
  frameOnShips: false,
  planningPhaseEntry: null,
  autoSkipCombatIfNoTargets: false,
  tutorialPhase: null,
};

export const deriveClientStateEntryPlan = (
  state: ClientState,
  gameState: GameState | null,
  playerId: PlayerId | -1,
  isLocalGame = false,
  map?: SolarSystemMap | null,
): ClientStateEntryPlan => {
  switch (state) {
    case 'menu':
      return {
        ...BASE_ENTRY_PLAN,
        hideTutorial: true,
        resetCamera: true,
      };
    case 'playing_astrogation':
      return {
        ...BASE_ENTRY_PLAN,
        startTurnTimer: !isLocalGame,
        frameOnShips: true,
        planningPhaseEntry: {
          phase: 'astrogation',
          selectedShipId: getFirstActionableShipId(gameState, playerId),
        },
        tutorialPhase: gameState ? 'astrogation' : null,
      };
    case 'playing_ordnance':
      return {
        ...BASE_ENTRY_PLAN,
        startTurnTimer: !isLocalGame,
        planningPhaseEntry: {
          phase: 'ordnance',
          selectedShipId:
            gameState && playerId >= 0
              ? getFirstOrdnanceActionableShipId(
                  gameState,
                  playerId as PlayerId,
                  map,
                )
              : null,
        },
        tutorialPhase: gameState ? 'ordnance' : null,
      };
    case 'playing_logistics':
      return {
        ...BASE_ENTRY_PLAN,
        startTurnTimer: !isLocalGame,
        hideTutorial: true,
      };
    case 'playing_combat':
      return {
        ...BASE_ENTRY_PLAN,
        startTurnTimer: !isLocalGame,
        planningPhaseEntry: {
          phase: 'combat',
          selectedShipId: getFirstActionableShipId(gameState, playerId),
        },
        autoSkipCombatIfNoTargets: true,
        tutorialPhase: gameState ? 'combat' : null,
      };
    case 'playing_movementAnim':
      return {
        ...BASE_ENTRY_PLAN,
        stopTurnTimer: true,
        hideTutorial: true,
      };
    case 'playing_opponentTurn':
      return {
        ...BASE_ENTRY_PLAN,
        stopTurnTimer: true,
        hideTutorial: true,
        frameOnShips: true,
      };
    case 'gameOver':
      return {
        ...BASE_ENTRY_PLAN,
        stopTurnTimer: true,
        hideTutorial: true,
      };
    case 'connecting':
    case 'waitingForOpponent':
    case 'playing_fleetBuilding':
      return BASE_ENTRY_PLAN;
  }
};

interface TransitionUI {
  showFleetBuilding: (state: GameState, playerId: PlayerId) => void;
}

interface TransitionTutorial {
  hideTip: () => void;
  onPhaseChange: (
    phase: 'astrogation' | 'ordnance' | 'combat',
    turnNumber: number,
    context?: {
      training?: boolean;
      targetBody?: string | null;
      movementFeedback?: string | null;
      canLandBody?: string | null;
      hasWeakGravity?: boolean;
    },
  ) => void;
}

interface TransitionRenderer {
  resetCamera: () => void;
  frameOnShips: () => void;
}

interface TransitionTurnTimer {
  start: () => void;
  stop: () => void;
}

export interface StateTransitionDeps {
  ctx: ClientSessionStateTransitionContext;
  getMap: () => SolarSystemMap;
  ui: TransitionUI;
  tutorial: TransitionTutorial;
  renderer: TransitionRenderer;
  turnTimer: TransitionTurnTimer;
  onStateChanged: (prevState: ClientState, nextState: ClientState) => void;
  hideTooltip: () => void;
  autoSkipCombatIfNoTargets: () => void;
}

export const applyClientStateTransition = (
  deps: StateTransitionDeps,
  newState: ClientState,
): void => {
  batch(() => {
    const prevState = deps.ctx.state;
    deps.ctx.state = newState;

    deps.onStateChanged(prevState, newState);
    deps.hideTooltip();

    const entryPlan = deriveClientStateEntryPlan(
      newState,
      deps.ctx.gameState,
      deps.ctx.playerId as PlayerId,
      deps.ctx.isLocalGame,
      deps.getMap(),
    );

    if (newState === 'playing_fleetBuilding') {
      deps.ui.showFleetBuilding(
        must(deps.ctx.gameState),
        deps.ctx.playerId as PlayerId,
      );
    }

    if (entryPlan.hideTutorial) {
      deps.tutorial.hideTip();
    }

    if (entryPlan.resetCamera) {
      deps.renderer.resetCamera();
    }

    if (entryPlan.stopTurnTimer) {
      deps.turnTimer.stop();
    }

    if (entryPlan.startTurnTimer) {
      deps.turnTimer.start();
    }

    if (entryPlan.planningPhaseEntry) {
      deps.ctx.planningState.enterPhase(
        entryPlan.planningPhaseEntry.phase,
        entryPlan.planningPhaseEntry.selectedShipId,
      );
    }

    if (entryPlan.autoSkipCombatIfNoTargets) {
      deps.autoSkipCombatIfNoTargets();
    }

    if (entryPlan.tutorialPhase && deps.ctx.gameState) {
      let canLandBody: string | null = null;
      let hasWeakGravity = false;
      const map = deps.getMap();
      if (
        entryPlan.tutorialPhase === 'astrogation' &&
        deps.ctx.playerId >= 0 &&
        map?.hexes?.size
      ) {
        for (const ship of deps.ctx.gameState.ships) {
          if (
            ship.owner !== deps.ctx.playerId ||
            ship.lifecycle !== 'active' ||
            ship.damage.disabledTurns > 0
          ) {
            continue;
          }
          if (!canLandBody && ship.fuel > 0) {
            const landCourse = computeCourse(ship, null, map, {
              destroyedBases: deps.ctx.gameState.destroyedBases,
              land: true,
            });
            if (
              landCourse.outcome === 'landing' &&
              landCourse.fuelSpent === 1 &&
              landCourse.landedAt
            ) {
              canLandBody = landCourse.landedAt;
            }
          }
          if (!hasWeakGravity) {
            const driftCourse = computeCourse(ship, null, map, {
              destroyedBases: deps.ctx.gameState.destroyedBases,
            });
            if (
              driftCourse.enteredGravityEffects.some(
                (effect) => effect.strength === 'weak',
              )
            ) {
              hasWeakGravity = true;
            }
          }
          if (canLandBody && hasWeakGravity) break;
        }
      }

      deps.tutorial.onPhaseChange(
        entryPlan.tutorialPhase,
        deps.ctx.gameState.turnNumber,
        {
          training: deps.ctx.onboardingEntry === 'training',
          targetBody:
            deps.ctx.playerId >= 0
              ? (deps.ctx.gameState.players[deps.ctx.playerId as PlayerId]
                  ?.targetBody ?? null)
              : null,
          movementFeedback: deps.ctx.trainingMovementFeedback,
          ...(canLandBody ? { canLandBody } : {}),
          ...(hasWeakGravity ? { hasWeakGravity: true } : {}),
        },
      );
    }

    if (entryPlan.frameOnShips) {
      deps.renderer.frameOnShips();
    }

    if (newState === 'playing_logistics' && deps.ctx.gameState) {
      deps.ctx.logisticsState = createLogisticsStore(
        deps.ctx.gameState,
        deps.ctx.playerId as PlayerId,
      );
    } else {
      deps.ctx.logisticsState = null;
    }
  });
};
