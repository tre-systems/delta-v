import { describe, expect, it, vi } from 'vitest';

import { createGameOrThrow } from '../../shared/engine/game-engine';
import { asGameId } from '../../shared/ids';
import {
  buildSolarSystemMap,
  findBaseHex,
  SCENARIOS,
} from '../../shared/map-data';
import {
  handleServerMessage,
  type MessageHandlerDeps,
} from './message-handler';
import { stubClientSession } from './session-model';

const createDeps = (): MessageHandlerDeps => {
  const state = createGameOrThrow(
    SCENARIOS.biplanetary,
    buildSolarSystemMap(),
    asGameId('MSGTEST'),
    findBaseHex,
    undefined,
    'biplanetary',
  );
  state.turnNumber = 5;
  state.phase = 'ordnance';
  state.activePlayer = 0;

  return {
    ctx: stubClientSession({
      state: 'playing_ordnance',
      playerId: 0,
      reconnectAttempts: 0,
      latencyMs: -1,
      gameState: state,
    }),
    setState: vi.fn(),
    applyGameState: vi.fn(),
    transitionToPhase: vi.fn(),
    presentMovementResult: vi.fn(),
    presentCombatResults: vi.fn(),
    showGameOverOutcome: vi.fn(),
    advanceToNextAttacker: vi.fn(),
    storePlayerToken: vi.fn(),
    resetTurnTelemetry: vi.fn(),
    onAnimationComplete: vi.fn(),
    logScenarioBriefing: vi.fn(),
    showScenarioBriefing: vi.fn(),
    trackEvent: vi.fn(),
    recordLatencySample: vi.fn(),
    renderer: {
      clearTrails: vi.fn(),
    },
    ui: {
      log: {
        logText: vi.fn(),
        setChatEnabled: vi.fn(),
        clear: vi.fn(),
      },
      overlay: {
        showToast: vi.fn(),
        hideGameOver: vi.fn(),
        showRematchPending: vi.fn(),
      },
    },
  };
};

describe('message-handler', () => {
  it('shows the mission briefing only when a match starts on turn one', () => {
    const initialDeps = createDeps();
    const initialGameState = initialDeps.ctx.gameState;
    if (!initialGameState) throw new Error('expected initial game state');
    const initialState = structuredClone(initialGameState);
    initialState.turnNumber = 1;
    initialState.phase = 'astrogation';

    handleServerMessage(initialDeps, {
      type: 'gameStart',
      state: initialState,
    });
    expect(initialDeps.showScenarioBriefing).toHaveBeenCalledWith(
      initialState,
      0,
    );

    const reconnectDeps = createDeps();
    const reconnectGameState = reconnectDeps.ctx.gameState;
    if (!reconnectGameState) throw new Error('expected reconnect game state');
    const resumedState = structuredClone(reconnectGameState);
    resumedState.turnNumber = 1;
    resumedState.phase = 'ordnance';

    handleServerMessage(reconnectDeps, {
      type: 'gameStart',
      state: resumedState,
    });
    expect(reconnectDeps.showScenarioBriefing).not.toHaveBeenCalled();
  });

  it('logs structured actionRejected hints instead of showing info toasts', () => {
    const deps = createDeps();
    const state = deps.ctx.gameState;

    if (!state) {
      throw new Error('expected game state');
    }

    handleServerMessage(deps, {
      type: 'actionRejected',
      reason: 'stalePhase',
      message: 'expected phase astrogation but server is in ordnance',
      submitterPlayerId: 0,
      expected: { turn: 4, phase: 'astrogation' },
      actual: {
        turn: 5,
        phase: 'ordnance',
        activePlayer: 0,
      },
      state,
    });

    expect(deps.ui.log.logText).toHaveBeenCalledWith(
      'The game moved on before that action could apply.',
      'log-system',
    );
    expect(deps.ui.overlay.showToast).not.toHaveBeenCalled();
    expect(deps.applyGameState).toHaveBeenCalledWith(state);
    expect(deps.transitionToPhase).toHaveBeenCalledTimes(1);
  });

  it('resyncs gameState to gameOver when actionRejected carries a completed match', () => {
    const deps = createDeps();
    const state = deps.ctx.gameState;
    if (!state) throw new Error('expected game state');
    const gameOverState = structuredClone(state);
    gameOverState.phase = 'gameOver';
    gameOverState.outcome = { winner: 1, reason: 'Fleet eliminated!' };

    handleServerMessage(deps, {
      type: 'actionRejected',
      reason: 'gameCompleted',
      message: 'Game already over',
      expected: { turn: 5, phase: 'ordnance' },
      actual: { turn: 5, phase: 'gameOver', activePlayer: 0 },
      state: gameOverState,
    });

    expect(deps.applyGameState).toHaveBeenCalledWith(gameOverState);
    expect(deps.showGameOverOutcome).toHaveBeenCalledWith(
      false,
      'Fleet eliminated!',
    );
    expect(deps.transitionToPhase).not.toHaveBeenCalled();
  });

  it('defers UI transition during movement animation on actionRejected while still applying state', () => {
    const deps = createDeps();
    deps.ctx.state = 'playing_movementAnim';
    const state = deps.ctx.gameState;
    if (!state) throw new Error('expected game state');

    handleServerMessage(deps, {
      type: 'actionRejected',
      reason: 'stalePhase',
      message: 'expected phase astrogation but server is in ordnance',
      expected: { turn: 4, phase: 'astrogation' },
      actual: { turn: 5, phase: 'ordnance', activePlayer: 0 },
      state,
    });

    expect(deps.applyGameState).toHaveBeenCalledWith(state);
    expect(deps.transitionToPhase).not.toHaveBeenCalled();
  });

  it('reconnects directly into combat, logistics, ordnance, and gameOver on gameStart', () => {
    const combatDeps = createDeps();
    if (!combatDeps.ctx.gameState) throw new Error('expected game state');
    const combatState = structuredClone(combatDeps.ctx.gameState);
    combatState.phase = 'combat';
    combatState.activePlayer = 0;

    handleServerMessage(combatDeps, {
      type: 'gameStart',
      state: combatState,
    });
    expect(combatDeps.setState).toHaveBeenCalledWith('playing_combat');

    const logisticsDeps = createDeps();
    if (!logisticsDeps.ctx.gameState) throw new Error('expected game state');
    const logisticsState = structuredClone(logisticsDeps.ctx.gameState);
    logisticsState.phase = 'logistics';
    logisticsState.activePlayer = 0;

    handleServerMessage(logisticsDeps, {
      type: 'gameStart',
      state: logisticsState,
    });
    expect(logisticsDeps.setState).toHaveBeenCalledWith('playing_logistics');

    const gameOverDeps = createDeps();
    if (!gameOverDeps.ctx.gameState) throw new Error('expected game state');
    const gameOverState = structuredClone(gameOverDeps.ctx.gameState);
    gameOverState.phase = 'gameOver';
    gameOverState.outcome = { winner: 0, reason: 'Escaped!' };

    handleServerMessage(gameOverDeps, {
      type: 'gameStart',
      state: gameOverState,
    });
    expect(gameOverDeps.setState).toHaveBeenCalledWith('gameOver');
    expect(gameOverDeps.showGameOverOutcome).toHaveBeenCalledWith(
      true,
      'Escaped!',
    );
  });

  it('disables chat for spectators and logs scenario briefing after applyGameState', () => {
    const callOrder: string[] = [];
    const deps = createDeps();
    deps.ctx.playerId = -1;
    deps.applyGameState = vi.fn(() => {
      callOrder.push('applyGameState');
    });
    deps.logScenarioBriefing = vi.fn(() => {
      callOrder.push('logScenarioBriefing');
    });
    const state = deps.ctx.gameState;
    if (!state) throw new Error('expected game state');

    handleServerMessage(deps, {
      type: 'gameStart',
      state,
    });

    expect(deps.ui.log.setChatEnabled).toHaveBeenCalledWith(false);
    expect(callOrder).toEqual(['applyGameState', 'logScenarioBriefing']);

    handleServerMessage(deps, {
      type: 'chat',
      playerId: 0,
      text: 'gl hf',
    });
    expect(deps.ui.log.logText).toHaveBeenCalledWith(
      'Player 1: gl hf',
      'log-chat-opponent',
    );
  });
});
