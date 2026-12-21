import { buildSolarSystemMap } from '../../shared/map-data';
import type { GameState, PlayerId } from '../../shared/types/domain';
import { playWarning } from '../audio';
import { createConnectivityController } from '../connectivity';
import { byId, clearHTML } from '../dom';
import { createInputHandler } from '../input';
import { shouldPresentToast, TOAST } from '../messages';
import type { Dispose } from '../reactive';
import { createRenderer } from '../renderer/renderer';
import { track } from '../telemetry';
import { createTutorial } from '../tutorial';
import { createUIManager } from '../ui/ui';
import type { AstrogationActionDeps } from './astrogation-actions';
import { setupClientRuntime } from './client-runtime';
import {
  type CombatActionDeps,
  resetCombatState as resetCombat,
} from './combat-actions';
import { createHudController } from './hud-controller';
import type { LocalGameFlowDeps } from './local-game-flow';
import {
  attachLocalGameSessionPersistence,
  deleteStoredLocalGameSession,
  loadStoredLocalGameSession,
  recordCompletedMatch,
} from './local-session-store';
import { renderTransferPanel } from './logistics-ui';
import { createMainInteractionController } from './main-interactions';
import type { MainNetworkDeps } from './main-session-network';
import { resumeLocalGameFromMain } from './main-session-network';
import { createMainSessionShell } from './main-session-shell';
import {
  type CameraControllerDeps,
  cycleShip,
  focusNearestEnemy,
  focusOwnFleet,
} from './navigation';
import type { OrdnanceActionDeps } from './ordnance-actions';
import type { ClientState } from './phase';
import { createPlayerProfileService } from './player-profile-service';
import {
  type PresentationDeps,
  presentCombatResults,
  showGameOverOutcome as presentGameOver,
  presentMovementResult,
} from './presentation';
import type { ReplayController } from './replay-controller';
import {
  type ClientSession,
  createInitialClientSession,
} from './session-model';
import { attachMainSessionEffects } from './session-signals';
import { createSessionTokenService } from './session-token-service';
import { createTurnTimerManager } from './timer';
import { deriveTrainingMovementFeedback } from './training-guidance';
import { createTurnTelemetryTracker } from './turn-telemetry';

export type { ClientSession, MainNetworkDeps };

/**
 * Composition root: wires session `ctx`, reactive session effects (`session-signals`),
 * lifecycle wiring (`main-session-shell`), HUD, and input. Prefer changing
 * behavior in `game/*` modules rather than growing this closure.
 *
 * **Composition ownership (see also `game-state-store.ts`):**
 * - `main-session-shell` owns client state transitions, message handling,
 *   replay wiring, connection lifecycle, and local transport bridging.
 * - `attachMainSessionEffects` owns the grouped reactive session -> renderer/UI/HUD
 *   subscriptions (selection, identity, combat controls, fleet panel, waiting copy,
 *   latency, logistics panel, HUD, and renderer game state).
 * - `clearTrails` and other renderer APIs stay presentation-owned here.
 */
export const createGameClient = () => {
  const ctx: ClientSession = createInitialClientSession();
  const playerProfile = createPlayerProfileService({
    storage: localStorage,
  });
  const sessionTokens = createSessionTokenService({
    storage: localStorage,
  });
  const disposeLocalGameSessionPersistence = attachLocalGameSessionPersistence(
    localStorage,
    ctx,
  );

  const canvas = byId<HTMLCanvasElement>('gameCanvas');
  const renderer = createRenderer(canvas, ctx.planningState, {
    isTrainingFlight: () => ctx.onboardingEntry === 'training',
  });
  const connectivity = createConnectivityController();
  const ui = createUIManager({
    playerProfile,
    sessionTokens,
    onlineSignal: connectivity.onlineSignal,
  });
  const tutorial = createTutorial({
    openHelpSection: (sectionElementId) => ui.openHelpSection(sectionElementId),
  });
  tutorial.onTelemetry = (evt, props) => track(evt, props);
  const tooltipEl = byId('shipTooltip');
  const transferPanelEl = byId('transferPanel');
  const map = buildSolarSystemMap();
  const turnTelemetry = createTurnTelemetryTracker();

  let applyGameState: (state: GameState) => void;
  let setState: (newState: ClientState) => void;
  let transitionToPhase: () => void;
  let replayController: ReplayController;

  const resetCombatState = () => {
    resetCombat(actionDeps.combatDeps);
  };

  const showToast = (message: string, type: 'error' | 'info' | 'success') => {
    if (!shouldPresentToast(type, ctx.onboardingEntry === 'training')) return;
    ui.overlay.showToast(message, type);
  };

  const renderLogisticsPanel = (state: typeof ctx.logisticsState) => {
    if (!state) {
      clearHTML(transferPanelEl);
      return;
    }

    renderTransferPanel(transferPanelEl, state);
  };

  const turnTimer = createTurnTimerManager({
    playWarning,
  });
  ui.bindTurnTimerSignal(turnTimer.viewSignal);

  const hud = createHudController({
    getGameState: () => ctx.gameStateSignal.peek(),
    getPlayerId: () => ctx.playerId as PlayerId,
    getClientState: () => ctx.stateSignal.peek(),
    getPlanningState: () => ctx.planningState,
    getMap: () => map,
    ui,
    renderer,
    tooltipEl,
  });

  const disposeSessionSubscriptions: Dispose = attachMainSessionEffects(ctx, {
    renderer,
    ui,
    hud,
    map,
    logistics: {
      renderLogisticsPanel,
    },
  });

  const cameraDeps: CameraControllerDeps = {
    getGameState: () => ctx.gameStateSignal.peek(),
    getPlayerId: () => ctx.playerId as PlayerId,
    getPlanningState: () => ctx.planningState,
    renderer,
    logText: (text, cssClass) => ui.log.logText(text, cssClass),
  };
  const camera = {
    cycleShip: (direction: 1 | -1) => cycleShip(cameraDeps, direction),
    focusNearestEnemy: () => focusNearestEnemy(cameraDeps),
    focusOwnFleet: () => focusOwnFleet(cameraDeps),
  };

  const logText = (text: string) => {
    ui.log.logText(text);
  };

  const presentationDeps: PresentationDeps = {
    applyGameState: (state) => applyGameState(state),
    setState: (s) => setState(s),
    resetCombatState,
    getGameState: () => ctx.gameStateSignal.peek(),
    getClientState: () => ctx.stateSignal.peek(),
    getPlayerId: () => ctx.playerId as PlayerId,
    getMap: () => map,
    onGameOverShown: () => replayController.onGameOverShown(),
    renderer,
    ui,
  };

  const astrogationDeps: AstrogationActionDeps = {
    getGameState: () => ctx.gameStateSignal.peek(),
    getClientState: () => ctx.stateSignal.peek(),
    getPlayerId: () => ctx.playerId as PlayerId,
    getTransport: () => ctx.transport,
    getMap: () => map,
    planningState: ctx.planningState,
    logText,
    track: (event, props) => track(event, props),
  };

  const combatDeps: CombatActionDeps = {
    getGameState: () => ctx.gameStateSignal.peek(),
    getClientState: () => ctx.stateSignal.peek(),
    getPlayerId: () => ctx.playerId as PlayerId,
    getTransport: () => ctx.transport,
    getMap: () => map,
    planningState: ctx.planningState,
    logText,
  };

  const ordnanceDeps: OrdnanceActionDeps = {
    getGameState: () => ctx.gameStateSignal.peek(),
    getClientState: () => ctx.stateSignal.peek(),
    getPlayerId: () => ctx.playerId as PlayerId,
    getMap: () => map,
    getTransport: () => ctx.transport,
    planningState: ctx.planningState,
    logText,
  };

  const showGameOverOutcome = (
    won: boolean,
    reason: string,
    ratingDelta?: number,
  ) => {
    const onboardingEntry = ctx.onboardingEntry;
    const trainingComplete = won && onboardingEntry === 'training';
    if (ctx.playerId >= 0) {
      recordCompletedMatch(localStorage);
    }
    track('game_over', {
      won,
      reason,
      scenario: ctx.scenario,
      mode: ctx.isLocalGame ? 'local' : 'multiplayer',
      turn: ctx.gameStateSignal.peek()?.turnNumber,
      ...(onboardingEntry ? { entry: onboardingEntry } : {}),
    });
    presentGameOver(presentationDeps, won, reason, ratingDelta, {
      trainingComplete,
    });
    if (trainingComplete) {
      ctx.onboardingEntry = 'post_training';
    }
  };

  const localGameFlowDeps: LocalGameFlowDeps = {
    getGameState: () => ctx.gameStateSignal.peek(),
    getPlayerId: () => ctx.playerId as PlayerId,
    getMap: () => map,
    getAIDifficulty: () => ctx.aiDifficulty,
    applyGameState: (state) => applyGameState(state),
    presentMovementResult: (
      state,
      movements,
      ordnanceMovements,
      events,
      done,
    ) => {
      const feedback =
        ctx.onboardingEntry === 'training'
          ? deriveTrainingMovementFeedback(
              state,
              ctx.playerId as PlayerId,
              movements,
              map,
            )
          : null;
      if (feedback) {
        ctx.trainingMovementFeedback = feedback;
      }
      presentMovementResult(
        presentationDeps,
        state,
        movements,
        ordnanceMovements,
        events,
        () => {
          if (feedback) {
            // The persistent tutorial card presents this guidance on the next
            // astrogation entry. Keep a durable copy in the log, but do not
            // duplicate it in a short-lived toast that competes for attention.
            logText(feedback);
          }
          done();
        },
      );
    },
    presentCombatResults: (prev, state, results, resetCombatFlag = true) =>
      presentCombatResults(
        presentationDeps,
        prev,
        state,
        results,
        resetCombatFlag,
      ),
    showGameOverOutcome,
    transitionToPhase: () => transitionToPhase(),
    logText,
    showToast,
  };

  const actionDeps = {
    astrogationDeps,
    combatDeps,
    ordnanceDeps,
    localGameFlowDeps,
    presentMovementResult: (
      state: GameState,
      movements: Parameters<typeof presentMovementResult>[2],
      ordnanceMovements: Parameters<typeof presentMovementResult>[3],
      events: Parameters<typeof presentMovementResult>[4],
      onComplete: () => void,
    ) =>
      presentMovementResult(
        presentationDeps,
        state,
        movements,
        ordnanceMovements,
        events,
        onComplete,
      ),
    presentCombatResults: (
      previousState: GameState,
      state: GameState,
      results: Parameters<typeof presentCombatResults>[3],
      resetCombatFlag = true,
    ) =>
      presentCombatResults(
        presentationDeps,
        previousState,
        state,
        results,
        resetCombatFlag,
      ),
    showGameOverOutcome,
  };

  const sessionShell = createMainSessionShell({
    ctx,
    map,
    renderer,
    ui,
    hud,
    actionDeps,
    turnTelemetry,
    playerProfile,
    sessionTokens,
    turnTimer,
    tutorial,
    tooltipEl,
    showToast,
    track,
    fetchImpl: globalThis.fetch.bind(globalThis),
    location: window.location,
    webSocketCtor: WebSocket,
  });

  applyGameState = sessionShell.applyGameState;
  replayController = sessionShell.replayController;
  setState = sessionShell.setState;
  transitionToPhase = sessionShell.transitionToPhase;

  const connection = sessionShell.connection;
  const sessionApi = sessionShell.sessionApi;
  const networkDeps: MainNetworkDeps = sessionShell.networkDeps;
  const exitToMenu = sessionShell.exitToMenu;

  const resumeLocalGame = (): boolean => {
    const snapshot = loadStoredLocalGameSession(localStorage);

    if (!snapshot) {
      ui.refreshMenuState();
      return false;
    }

    resumeLocalGameFromMain(networkDeps, snapshot);
    interactions.showToast(TOAST.session.localGameRestored, 'info');
    return true;
  };

  const discardLocalGame = (): void => {
    deleteStoredLocalGameSession(localStorage);
    ui.refreshMenuState();
  };

  const interactions = createMainInteractionController({
    canvas,
    map,
    ctx,
    actionDeps,
    ui,
    renderer,
    camera,
    hud,
    replayController,
    sessionApi,
    mainNetworkDeps: networkDeps,
    setAIDifficulty: (difficulty) => {
      ctx.aiDifficulty = difficulty;
    },
    resetTutorial: () => tutorial.reset(),
    onTutorialGameplayAction: (action) => tutorial.onGameplayAction(action),
    resumeLocalGame,
    discardLocalGame,
    exitToMenu: () => {
      exitToMenu();
      ui.refreshMenuState();
    },
    trackEvent: (event, props) => track(event, props),
  });

  const input = createInputHandler(canvas, renderer.camera, (event) =>
    interactions.handleInput(event),
  );

  const disposeBrowserEvents = setupClientRuntime({
    canvas,
    map,
    tooltipEl,
    renderer,
    input,
    ui,
    ctx,
    interactions,
    updateTooltip: (x, y) => hud.updateTooltip(x, y),
    onUpdateSoundButton: () => hud.updateSoundButton(),
    resumeLocalGame,
    setMenuState: () => {
      setState('menu');
      ui.refreshMenuState();
    },
  });

  return {
    renderer,
    showToast: interactions.showToast,
    dispose() {
      disposeSessionSubscriptions?.();
      disposeLocalGameSessionPersistence();
      connection.close();
      turnTimer.stop();
      disposeBrowserEvents();
      input.dispose();
      renderer.stop();
      ui.dispose();
      tutorial.dispose();
      connectivity.dispose();
    },
  };
};

export type GameClient = ReturnType<typeof createGameClient>;
