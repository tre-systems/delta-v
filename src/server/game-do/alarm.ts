import { buildCandidates } from '../../shared/agent/candidates';
import { buildAIFleetPurchases } from '../../shared/ai';
import { TURN_TIMEOUT_MS } from '../../shared/constants';
import type { EngineEvent } from '../../shared/engine/engine-events';
import {
  processAstrogation,
  processFleetReady,
  skipCombat,
  skipLogistics,
  skipOrdnance,
} from '../../shared/engine/game-engine';
import {
  applyDisconnectForfeit,
  getOrderableShipsForPlayer,
} from '../../shared/engine/util';
import type {
  AstrogationOrder,
  GameState,
  PlayerId,
  SolarSystemMap,
} from '../../shared/types/domain';
import type { C2S } from '../../shared/types/protocol';
import { scheduleArchiveCompletedMatch } from './match-archive';
import {
  type PublishStateChangeOptions,
  resolveCombatBroadcast,
  resolveMovementBroadcast,
  type StatefulServerMessage,
  toStateUpdateMessage,
} from './message-builders';
import {
  readAlarmDeadlines,
  readDisconnectedPlayer,
  resolveAlarmAction,
} from './session';
import { GAME_DO_STORAGE_KEYS } from './storage-keys';
import { isDurableObjectCodeUpdateError } from './telemetry';

export interface TurnTimeoutOutcome {
  state: GameState;
  primaryMessage?: StatefulServerMessage;
  events: EngineEvent[];
  lastTurnAutoPlayed: {
    seat: PlayerId;
    index: number;
    reason: 'timeout';
  };
}

const candidateIndexForAppliedAction = (
  gameState: GameState,
  playerId: PlayerId,
  map: SolarSystemMap,
  applied: C2S,
): number => {
  const candidates = buildCandidates(gameState, playerId, map);
  const key = JSON.stringify(applied);
  const idx = candidates.findIndex((c) => JSON.stringify(c) === key);
  return idx >= 0 ? idx : 0;
};

export const resolveTurnTimeoutOutcome = (
  gameState: GameState,
  map: SolarSystemMap,
  rng: () => number,
): TurnTimeoutOutcome | null => {
  const { activePlayer: playerId, phase } = gameState;

  if (phase === 'fleetBuilding') {
    const otherPlayer: PlayerId = playerId === 0 ? 1 : 0;
    const seat = [playerId, otherPlayer].find(
      (p) => !gameState.players[p].ready,
    );

    if (seat === undefined) {
      return null;
    }
    const aiPurchases = buildAIFleetPurchases(gameState, seat, 'normal');
    let purchases = aiPurchases;
    let result = processFleetReady(gameState, seat, purchases, map);

    if ('error' in result && aiPurchases.length > 0) {
      purchases = [];
      result = processFleetReady(gameState, seat, purchases, map);
    }

    if ('error' in result) {
      return null;
    }
    const applied: C2S = { type: 'fleetReady', purchases };
    const index = candidateIndexForAppliedAction(gameState, seat, map, applied);

    return {
      state: result.state,
      events: result.engineEvents,
      lastTurnAutoPlayed: { seat, index, reason: 'timeout' },
    };
  }

  if (phase === 'astrogation') {
    const orders: AstrogationOrder[] = getOrderableShipsForPlayer(
      gameState,
      playerId,
    ).map((ship) => ({ shipId: ship.id, burn: null, overload: null }));
    const applied: C2S = { type: 'astrogation', orders };
    const index = candidateIndexForAppliedAction(
      gameState,
      playerId,
      map,
      applied,
    );

    const result = processAstrogation(gameState, playerId, orders, map, rng);

    return 'error' in result
      ? null
      : {
          state: result.state,
          primaryMessage: resolveMovementBroadcast(result),
          events: result.engineEvents,
          lastTurnAutoPlayed: { seat: playerId, index, reason: 'timeout' },
        };
  }

  if (phase === 'ordnance') {
    const applied: C2S = { type: 'skipOrdnance' };
    const index = candidateIndexForAppliedAction(
      gameState,
      playerId,
      map,
      applied,
    );
    const result = skipOrdnance(gameState, playerId, map, rng);

    return 'error' in result
      ? null
      : {
          state: result.state,
          primaryMessage: resolveMovementBroadcast(result, 'stateUpdate'),
          events: result.engineEvents,
          lastTurnAutoPlayed: { seat: playerId, index, reason: 'timeout' },
        };
  }

  if (phase === 'combat') {
    const applied: C2S = { type: 'skipCombat' };
    const index = candidateIndexForAppliedAction(
      gameState,
      playerId,
      map,
      applied,
    );
    const result = skipCombat(gameState, playerId, map, rng);

    return 'error' in result
      ? null
      : {
          state: result.state,
          primaryMessage: resolveCombatBroadcast(result),
          events: result.engineEvents,
          lastTurnAutoPlayed: { seat: playerId, index, reason: 'timeout' },
        };
  }

  if (phase === 'logistics') {
    const applied: C2S = { type: 'skipLogistics' };
    const index = candidateIndexForAppliedAction(
      gameState,
      playerId,
      map,
      applied,
    );
    const result = skipLogistics(gameState, playerId, map);

    return 'error' in result
      ? null
      : {
          state: result.state,
          primaryMessage: toStateUpdateMessage(
            result.state,
            result.engineEvents,
          ),
          events: result.engineEvents,
          lastTurnAutoPlayed: { seat: playerId, index, reason: 'timeout' },
        };
  }

  return null;
};

export type GameDoTurnTimeoutDeps = {
  storage: DurableObjectStorage;
  map: SolarSystemMap;
  getCurrentGameState: () => Promise<GameState | null>;
  getActionRng: () => Promise<() => number>;
  getGameCode: () => Promise<string>;
  reportEngineError: (
    code: string,
    phase: string,
    turn: number,
    err: unknown,
  ) => void;
  publishStateChange: (
    state: GameState,
    primaryMessage?: StatefulServerMessage,
    options?: PublishStateChangeOptions,
  ) => Promise<void>;
  rescheduleAlarm: () => Promise<void>;
};

export const runGameDoTurnTimeout = async (
  deps: GameDoTurnTimeoutDeps,
): Promise<void> => {
  await deps.storage.delete(GAME_DO_STORAGE_KEYS.turnTimeoutAt);
  const gameState = await deps.getCurrentGameState();

  if (!gameState || gameState.phase === 'gameOver') {
    await deps.rescheduleAlarm();
    return;
  }
  // Re-arm the turn timer for another full window when the timeout couldn't
  // resolve an outcome. The deadline was deleted above, so without this a
  // failed resolution would silently kill turn timeouts for the rest of the
  // match and leave a stalled game to the inactivity reaper.
  const rearmTurnTimer = async (): Promise<void> => {
    await deps.storage.put(
      GAME_DO_STORAGE_KEYS.turnTimeoutAt,
      Date.now() + TURN_TIMEOUT_MS,
    );
    await deps.rescheduleAlarm();
  };
  let outcome: ReturnType<typeof resolveTurnTimeoutOutcome>;
  try {
    const rng = await deps.getActionRng();
    outcome = resolveTurnTimeoutOutcome(gameState, deps.map, rng);
  } catch (err) {
    const code = await deps.getGameCode();
    console.error(
      `Engine error during turn timeout in game ${code}`,
      `(phase=${gameState.phase},` + ` turn=${gameState.turnNumber}):`,
      err,
    );
    deps.reportEngineError(code, gameState.phase, gameState.turnNumber, err);
    await rearmTurnTimer();
    return;
  }

  if (!outcome) {
    if (gameState.phase === 'waiting') {
      await deps.rescheduleAlarm();
    } else {
      await rearmTurnTimer();
    }
    return;
  }
  await deps.publishStateChange(outcome.state, outcome.primaryMessage, {
    actor: null,
    events: outcome.events,
    lastTurnAutoPlayed: outcome.lastTurnAutoPlayed,
  });
};

export type GameDoAlarmEnv = {
  MATCH_ARCHIVE?: R2Bucket;
  DB: D1Database;
};

export type GameDoAlarmDeps = {
  now: number;
  storage: DurableObjectStorage;
  env: GameDoAlarmEnv;
  waitUntil: (promise: Promise<unknown>) => void;
  getWebSockets: () => WebSocket[];
  map: SolarSystemMap;
  getCurrentGameState: () => Promise<GameState | null>;
  getGameCode: () => Promise<string>;
  getActionRng: () => Promise<() => number>;
  runBotTurn: () => Promise<void>;
  clearDisconnectMarker: () => Promise<void>;
  rescheduleAlarm: () => Promise<void>;
  publishStateChange: (
    state: GameState,
    primaryMessage?: StatefulServerMessage,
    options?: PublishStateChangeOptions,
  ) => Promise<void>;
  reportEngineError: (
    code: string,
    phase: string,
    turn: number,
    err: unknown,
  ) => void;
  reportGameAbandoned: (props: {
    gameId: string;
    turn: number;
    phase: string;
    reason: string;
    scenario: string;
  }) => void;
  reportLifecycle?: (
    event: 'disconnect_grace_expired' | 'turn_timeout_fired',
    props: Record<string, unknown>,
  ) => void;
  archiveRoomState: () => Promise<void>;
};

export const runGameDoAlarm = async (deps: GameDoAlarmDeps): Promise<void> => {
  try {
    const disconnectedPlayer = await readDisconnectedPlayer(deps.storage);
    const deadlines = await readAlarmDeadlines(deps.storage);
    const action = resolveAlarmAction({
      now: deps.now,
      disconnectedPlayer,
      ...deadlines,
    });
    switch (action.type) {
      case 'disconnectExpired': {
        const code = await deps.getGameCode();
        deps.reportLifecycle?.('disconnect_grace_expired', {
          code,
          player: action.playerId,
        });
        await deps.clearDisconnectMarker();
        const gameState = await deps.getCurrentGameState();

        if (!gameState || gameState.phase === 'gameOver') {
          await deps.rescheduleAlarm();
          return;
        }
        const forfeit = applyDisconnectForfeit(gameState, action.playerId);
        await deps.publishStateChange(forfeit.state, undefined, {
          actor: null,
          restartTurnTimer: false,
          events: forfeit.events,
        });
        return;
      }
      case 'turnTimeout': {
        const gameStateBefore = await deps.getCurrentGameState();
        if (gameStateBefore && gameStateBefore.phase !== 'gameOver') {
          const code = await deps.getGameCode();
          deps.reportLifecycle?.('turn_timeout_fired', {
            code,
            gameId: String(gameStateBefore.gameId),
            turn: gameStateBefore.turnNumber,
            phase: gameStateBefore.phase,
            activePlayer: gameStateBefore.activePlayer,
          });
        }
        await runGameDoTurnTimeout({
          storage: deps.storage,
          map: deps.map,
          getCurrentGameState: deps.getCurrentGameState,
          getActionRng: deps.getActionRng,
          getGameCode: deps.getGameCode,
          reportEngineError: deps.reportEngineError,
          publishStateChange: deps.publishStateChange,
          rescheduleAlarm: deps.rescheduleAlarm,
        });
        return;
      }
      case 'botTurn':
        await deps.runBotTurn();
        return;
      case 'inactivityTimeout': {
        const gameState = await deps.getCurrentGameState();

        if (gameState) {
          if (gameState.phase !== 'gameOver') {
            deps.reportGameAbandoned({
              gameId: String(gameState.gameId),
              turn: gameState.turnNumber,
              phase: gameState.phase,
              reason: 'inactivity',
              scenario: gameState.scenario,
            });
          }
          const code = await deps.getGameCode();
          scheduleArchiveCompletedMatch(
            {
              storage: deps.storage,
              r2: deps.env.MATCH_ARCHIVE,
              db: deps.env.DB,
              waitUntil: deps.waitUntil,
            },
            gameState,
            code,
          );
        }
        for (const ws of deps.getWebSockets()) {
          try {
            ws.close(1000, 'Inactivity timeout');
          } catch {}
        }
        await deps.archiveRoomState();
        return;
      }
      case 'reschedule':
        await deps.rescheduleAlarm();
        return;
      default: {
        const _exhaustive: never = action;
        return _exhaustive;
      }
    }
  } catch (err) {
    if (isDurableObjectCodeUpdateError(err)) {
      throw err;
    }
    console.error('Alarm handler failed, rescheduling:', err);
    try {
      await deps.rescheduleAlarm();
    } catch (rescheduleErr) {
      console.error('Failed to reschedule alarm after error:', rescheduleErr);
    }
  }
};
