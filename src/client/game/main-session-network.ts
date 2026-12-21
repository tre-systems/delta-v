import { createGame } from '../../shared/engine/game-engine';
import { asGameId } from '../../shared/ids';
import type { ScenarioKey } from '../../shared/map-data';
import { findBaseHex, isValidScenario, SCENARIOS } from '../../shared/map-data';
import type { GameState, PlayerId } from '../../shared/types/domain';
import type { S2C } from '../../shared/types/protocol';
import type { Renderer } from '../renderer/renderer';
import type { ScenarioBriefingCopyOverride } from '../ui/scenario-briefing-view';
import type { UIManager } from '../ui/ui';
import type { ConnectionManager } from './connection';
import type { HudController } from './hud-controller';
import type { StoredLocalGameSession } from './local-session-store';
import {
  handleServerMessage,
  type MessageHandlerDeps,
} from './message-handler';
import type { ClientState } from './phase';
import type { ReplayController } from './replay-controller';
import type { SessionApi } from './session-api';
import {
  type ArchivedReplaySessionDeps,
  beginArchivedReplaySession,
  beginJoinGameSession,
  beginSpectateGameSession,
  exitToMenuSession,
  type JoinGameSessionDeps,
  resumeLocalGameSession,
  startLocalGameSession,
} from './session-controller';
import { buildGameRoute } from './session-links';
import type { ClientSession } from './session-model';
import type { SessionTokenService } from './session-token-service';
import type { TurnTelemetryTracker } from './turn-telemetry';

export interface MainNetworkDeps {
  ctx: ClientSession;
  map: ReturnType<typeof import('../../shared/map-data').buildSolarSystemMap>;
  renderer: Renderer;
  ui: UIManager;
  hud: HudController;
  turnTelemetry: TurnTelemetryTracker;
  sessionApi: Pick<SessionApi, 'validateJoin' | 'fetchArchivedReplay'>;
  /** Abort an in-flight archived-replay `fetch` (e.g. user hits Cancel / menu). */
  abortInflightArchivedReplayFetch?: () => void;
  /** Remember the `AbortController` for the active archived replay fetch. */
  registerArchivedReplayFetchAbort?: (controller: AbortController) => void;
  /** Clear the registered controller only if it is still the active one. */
  releaseArchivedReplayFetchAbortIfMatches?: (
    controller: AbortController,
  ) => void;
  sessionTokens: Pick<
    SessionTokenService,
    'getStoredPlayerToken' | 'storePlayerToken'
  >;
  connection: ConnectionManager;
  replayController: Pick<ReplayController, 'startArchivedReplay'>;
  setState: (state: ClientState) => void;
  applyGameState: (state: GameState) => void;
  transitionToPhase: () => void;
  onAnimationComplete: () => void;
  runLocalAI: () => void;
  track: (event: string, props?: Record<string, unknown>) => void;
  createLocalTransport: () => import('./transport').GameTransport;
  stopTurnTimer: () => void;
}

const replaceMainRoute = (route: string): void => {
  history.replaceState(null, '', route);
};

// Validates an untrusted scenario string and returns the definition + key.
// Falls back to 'biplanetary' for unknown keys.
const resolveScenario = (scenario: string) => {
  const key: ScenarioKey = isValidScenario(scenario) ? scenario : 'biplanetary';
  return { def: SCENARIOS[key], key };
};

export const startLocalGameFromMain = (
  deps: MainNetworkDeps,
  scenario: string,
  briefingCopy?: ScenarioBriefingCopyOverride,
  preferredSide?: PlayerId | null,
): void => {
  deps.ui.overlay.hideGameOver();
  deps.ui.log.setLocalGame(true);
  const sessionDeps = {
    ctx: deps.ctx,
    createLocalTransport: deps.createLocalTransport,
    createLocalGameState: (selectedScenario: string) => {
      const { def, key } = resolveScenario(selectedScenario);
      const localRng =
        deps.ctx.onboardingEntry === 'training' ? () => 0 : Math.random;
      return createGame(
        def,
        deps.map,
        asGameId('LOCAL'),
        findBaseHex,
        localRng,
        key,
      );
    },
    getScenarioName: (selectedScenario: string) =>
      resolveScenario(selectedScenario).def.name,
    resetTurnTelemetry: () => deps.turnTelemetry.reset(),
    clearTrails: () => deps.renderer.clearTrails(),
    clearLog: () => deps.ui.log.clear(),
    setChatEnabled: (enabled: boolean) => deps.ui.log.setChatEnabled(enabled),
    logText: (text: string) => deps.ui.log.logText(text),
    trackGameCreated: (details: {
      scenario: string;
      mode: 'local';
      difficulty: import('../../shared/ai').AIDifficulty;
    }) => {
      const entry = deps.ctx.onboardingEntry;
      const props = entry ? { ...details, entry } : details;
      deps.track('game_created', props);
      deps.track('ai_game_started', {
        scenario: details.scenario,
        difficulty: details.difficulty,
        ...(entry ? { entry } : {}),
      });
      if (entry === 'post_training') {
        deps.ctx.onboardingEntry = null;
      }
    },
    applyGameState: deps.applyGameState,
    logScenarioBriefing: () => deps.hud.logScenarioBriefing(),
    showScenarioBriefing: (
      state: GameState,
      playerId: PlayerId,
      onDismiss?: () => void,
    ) => deps.ui.showScenarioBriefing(state, playerId, briefingCopy, onDismiss),
    setState: deps.setState,
    runLocalAI: deps.runLocalAI,
  };

  if (preferredSide !== undefined) {
    startLocalGameSession(sessionDeps, scenario, preferredSide);
  } else {
    startLocalGameSession(sessionDeps, scenario);
  }
};

export const resumeLocalGameFromMain = (
  deps: MainNetworkDeps,
  snapshot: StoredLocalGameSession,
): void => {
  deps.ui.overlay.hideGameOver();
  deps.ui.log.setLocalGame(true);
  resumeLocalGameSession(
    {
      ctx: deps.ctx,
      createLocalTransport: deps.createLocalTransport,
      createLocalGameState: (selectedScenario) => {
        const { def, key } = resolveScenario(selectedScenario);
        return createGame(
          def,
          deps.map,
          asGameId('LOCAL'),
          findBaseHex,
          undefined,
          key,
        );
      },
      getScenarioName: (selectedScenario) =>
        resolveScenario(selectedScenario).def.name,
      resetTurnTelemetry: () => deps.turnTelemetry.reset(),
      clearTrails: () => deps.renderer.clearTrails(),
      clearLog: () => deps.ui.log.clear(),
      setChatEnabled: (enabled) => deps.ui.log.setChatEnabled(enabled),
      logText: (text) => deps.ui.log.logText(text),
      trackGameCreated: (details) => {
        deps.track('game_created', details);
        deps.track('ai_game_started', {
          scenario: details.scenario,
          difficulty: details.difficulty,
        });
      },
      applyGameState: deps.applyGameState,
      logScenarioBriefing: () => deps.hud.logScenarioBriefing(),
      showScenarioBriefing: (state, playerId, onDismiss) =>
        deps.ui.showScenarioBriefing(state, playerId, undefined, onDismiss),
      setState: deps.setState,
      runLocalAI: deps.runLocalAI,
    },
    snapshot,
  );
};

export const beginSpectateGameFromMain = (
  deps: MainNetworkDeps,
  code: string,
): void => {
  beginSpectateGameSession(
    {
      ctx: deps.ctx,
      resetTurnTelemetry: () => deps.turnTelemetry.reset(),
      replaceRoute: replaceMainRoute,
      buildGameRoute,
      connect: (gameCode) => deps.connection.connect(gameCode),
      setWaitingScreenState: (state) => {
        deps.ctx.waitingScreenState = state;
      },
      setState: deps.setState,
    },
    code,
  );
};

export const beginArchivedReplayFromMain = (
  deps: MainNetworkDeps,
  code: string,
  gameId: string,
): void => {
  deps.ui.log.setLocalGame(false);
  deps.abortInflightArchivedReplayFetch?.();
  const ac = new AbortController();
  deps.registerArchivedReplayFetchAbort?.(ac);
  const archivedReplayDeps: ArchivedReplaySessionDeps = {
    ctx: deps.ctx,
    resetTurnTelemetry: () => deps.turnTelemetry.reset(),
    replaceRoute: replaceMainRoute,
    buildGameRoute,
    setWaitingScreenState: (state) => {
      deps.ctx.waitingScreenState = state;
    },
    setState: deps.setState,
    fetchArchivedReplay: (gameCode, gameId, signal) =>
      deps.sessionApi.fetchArchivedReplay(gameCode, gameId, signal),
    applyGameState: deps.applyGameState,
    startArchivedReplay: (timeline) =>
      deps.replayController.startArchivedReplay(timeline),
    clearLog: () => deps.ui.log.clear(),
    setChatEnabled: (enabled) => deps.ui.log.setChatEnabled(enabled),
    logText: (text, cssClass) => deps.ui.log.logText(text, cssClass),
    showToast: (message, type) => deps.ui.overlay.showToast(message, type),
    exitToMenu: () => {
      deps.abortInflightArchivedReplayFetch?.();
      exitToMenuSession({
        ctx: deps.ctx,
        stopPing: () => deps.connection.stopPing(),
        stopTurnTimer: deps.stopTurnTimer,
        closeConnection: () => deps.connection.close(),
        resetTurnTelemetry: () => deps.turnTelemetry.reset(),
        replaceRoute: () => replaceMainRoute('/matches'),
        setState: deps.setState,
        hideGameOver: () => deps.ui.overlay.hideGameOver(),
        hideScenarioBriefing: () => deps.ui.hideScenarioBriefing?.(),
      });
    },
    setScenario: (scenario) => {
      deps.ctx.scenario = scenario;
    },
  };
  void (async () => {
    try {
      await beginArchivedReplaySession(
        archivedReplayDeps,
        code,
        gameId,
        ac.signal,
      );
    } finally {
      deps.releaseArchivedReplayFetchAbortIfMatches?.(ac);
    }
  })();
};

export const beginJoinGameFromMain = (
  deps: MainNetworkDeps,
  code: string,
  playerToken: string | null,
): void => {
  deps.ui.log.setLocalGame(false);
  const joinDeps: JoinGameSessionDeps = {
    ctx: deps.ctx,
    resetTurnTelemetry: () => deps.turnTelemetry.reset(),
    replaceRoute: replaceMainRoute,
    buildGameRoute,
    connect: (gameCode) => deps.connection.connect(gameCode),
    setWaitingScreenState: (state) => {
      deps.ctx.waitingScreenState = state;
    },
    setState: deps.setState,
    getStoredPlayerToken: (gameCode) =>
      deps.sessionTokens.getStoredPlayerToken(gameCode),
    storePlayerToken: (gameCode, token) =>
      deps.sessionTokens.storePlayerToken(gameCode, token),
    validateJoin: (gameCode, token) =>
      deps.sessionApi.validateJoin(gameCode, token),
    showToast: (message, type) => deps.ui.overlay.showToast(message, type),
    exitToMenu: () => exitToMenuFromMain(deps),
    selectCodeInput: () => deps.ui.selectCodeInput(),
    fallbackToSpectator: (gameCode) =>
      beginSpectateGameSession(
        {
          ctx: deps.ctx,
          resetTurnTelemetry: () => deps.turnTelemetry.reset(),
          replaceRoute: replaceMainRoute,
          buildGameRoute,
          connect: (nextGameCode) => deps.connection.connect(nextGameCode),
          setWaitingScreenState: (state) => {
            deps.ctx.waitingScreenState = state;
          },
          setState: deps.setState,
        },
        gameCode,
      ),
  };
  void beginJoinGameSession(joinDeps, code, playerToken);
};

export const handleServerMessageFromMain = (
  handlerDeps: MessageHandlerDeps,
  msg: S2C,
  onGameOver: () => void,
): void => {
  handleServerMessage(handlerDeps, msg);

  if (msg.type === 'gameOver') {
    onGameOver();
  }
};

export const exitToMenuFromMain = (deps: MainNetworkDeps): void => {
  deps.abortInflightArchivedReplayFetch?.();
  exitToMenuSession({
    ctx: deps.ctx,
    stopPing: () => deps.connection.stopPing(),
    stopTurnTimer: deps.stopTurnTimer,
    closeConnection: () => deps.connection.close(),
    resetTurnTelemetry: () => deps.turnTelemetry.reset(),
    replaceRoute: () => replaceMainRoute('/'),
    setState: deps.setState,
    hideGameOver: () => deps.ui.overlay.hideGameOver(),
    hideScenarioBriefing: () => deps.ui.hideScenarioBriefing?.(),
  });
};

export const exitArchivedReplayFromMain = (deps: MainNetworkDeps): void => {
  deps.abortInflightArchivedReplayFetch?.();
  exitToMenuSession({
    ctx: deps.ctx,
    stopPing: () => deps.connection.stopPing(),
    stopTurnTimer: deps.stopTurnTimer,
    closeConnection: () => deps.connection.close(),
    resetTurnTelemetry: () => deps.turnTelemetry.reset(),
    replaceRoute: () => replaceMainRoute('/matches'),
    setState: deps.setState,
    hideGameOver: () => deps.ui.overlay.hideGameOver(),
    hideScenarioBriefing: () => deps.ui.hideScenarioBriefing?.(),
  });
};
