import type { PlayerToken, RoomCode } from '../../shared/ids';
import type {
  CombatResult,
  ErrorCode,
  GameState,
  MovementEvent,
  OrdnanceMovement,
  Phase,
  PlayerId,
  ShipMovement,
} from '../../shared/types/domain';
import type {
  ActionRejectedReason,
  LogisticsTransferLogEvent,
  S2C,
} from '../../shared/types/protocol';
import { deriveGameStartClientState } from './connection';
import type { ClientState } from './phase';

export type ClientMessagePlan =
  | {
      kind: 'welcome';
      playerId: PlayerId;
      code: RoomCode;
      playerToken: PlayerToken;
      showReconnectToast: boolean;
      nextState: ClientState | null;
    }
  | {
      kind: 'spectatorWelcome';
      code: RoomCode;
      showReconnectToast: boolean;
      nextState: ClientState | null;
    }
  | { kind: 'matchFound' }
  | {
      kind: 'gameStart';
      state: GameState;
      nextState: ClientState;
    }
  | {
      kind: 'movementResult';
      state: GameState;
      movements: ShipMovement[];
      ordnanceMovements: OrdnanceMovement[];
      events: MovementEvent[];
    }
  | {
      kind: 'combatResult';
      state: GameState;
      results: CombatResult[];
      shouldTransition: true;
    }
  | {
      kind: 'combatSingleResult';
      state: GameState;
      result: CombatResult;
    }
  | {
      kind: 'stateUpdate';
      state: GameState;
      shouldTransition: boolean;
      transferEvents?: LogisticsTransferLogEvent[];
    }
  | {
      kind: 'gameOver';
      won: boolean;
      reason: string;
      ratingDelta?: number;
    }
  | { kind: 'rematchPending' }
  | {
      kind: 'error';
      message: string;
      code?: ErrorCode;
    }
  | {
      kind: 'actionAccepted';
      guardStatus: 'inSync' | 'stalePhaseForgiven';
      submitterPlayerId?: PlayerId;
      expected: {
        turn?: number;
        phase?: Phase;
      };
      actual: {
        turn: number;
        phase: Phase;
        activePlayer: PlayerId;
      };
    }
  | {
      kind: 'actionRejected';
      reason: ActionRejectedReason;
      message: string;
      submitterPlayerId?: PlayerId;
      expected: {
        turn?: number;
        phase?: Phase;
      };
      actual: {
        turn: number;
        phase: Phase;
        activePlayer: PlayerId;
      };
      state?: GameState;
      shouldTransition: boolean;
    }
  | {
      kind: 'chat';
      playerId: PlayerId;
      text: string;
    }
  | {
      kind: 'pong';
      latencyMs: number | null;
    }
  | {
      kind: 'opponentStatus';
      status: 'disconnected' | 'reconnected';
      graceDeadlineMs?: number;
    };

export const deriveClientMessagePlan = (
  currentState: ClientState,
  reconnectAttempts: number,
  playerId: PlayerId | -1,
  nowMs: number,
  msg: S2C,
): ClientMessagePlan => {
  switch (msg.type) {
    case 'welcome':
      return {
        kind: 'welcome',
        playerId: msg.playerId,
        code: msg.code,
        playerToken: msg.playerToken,
        showReconnectToast: reconnectAttempts > 0,
        nextState: currentState === 'connecting' ? 'waitingForOpponent' : null,
      };
    case 'spectatorWelcome':
      return {
        kind: 'spectatorWelcome',
        code: msg.code,
        showReconnectToast: reconnectAttempts > 0,
        nextState: currentState === 'connecting' ? 'waitingForOpponent' : null,
      };
    case 'matchFound':
      return { kind: 'matchFound' };
    case 'gameStart':
      return {
        kind: 'gameStart',
        state: msg.state,
        nextState: deriveGameStartClientState(msg.state, playerId),
      };
    case 'movementResult':
      return {
        kind: 'movementResult',
        state: msg.state,
        movements: msg.movements,
        ordnanceMovements: msg.ordnanceMovements,
        events: msg.events,
      };
    case 'combatResult':
      return {
        kind: 'combatResult',
        state: msg.state,
        results: msg.results,
        shouldTransition: true,
      };
    case 'combatSingleResult':
      return {
        kind: 'combatSingleResult',
        state: msg.state,
        result: msg.result,
      };
    case 'stateUpdate': {
      const shouldTransition = currentState !== 'playing_movementAnim';
      const transfers = msg.transferEvents;

      if (transfers !== undefined && transfers.length > 0) {
        return {
          kind: 'stateUpdate',
          state: msg.state,
          shouldTransition,
          transferEvents: transfers,
        };
      }

      return {
        kind: 'stateUpdate',
        state: msg.state,
        shouldTransition,
      };
    }
    case 'gameOver':
      return {
        kind: 'gameOver',
        won: msg.winner === playerId,
        reason: msg.reason,
        ...(msg.ratingDelta !== undefined
          ? { ratingDelta: msg.ratingDelta }
          : {}),
      };
    case 'rematchPending':
      return { kind: 'rematchPending' };
    case 'error':
      return {
        kind: 'error',
        message: msg.message,
        code: msg.code,
      };
    case 'actionAccepted':
      return {
        kind: 'actionAccepted',
        guardStatus: msg.guardStatus,
        ...(msg.submitterPlayerId !== undefined
          ? { submitterPlayerId: msg.submitterPlayerId }
          : {}),
        expected: msg.expected,
        actual: msg.actual,
      };
    case 'actionRejected':
      return {
        kind: 'actionRejected',
        reason: msg.reason,
        message: msg.message,
        ...(msg.submitterPlayerId !== undefined
          ? { submitterPlayerId: msg.submitterPlayerId }
          : {}),
        expected: msg.expected,
        actual: msg.actual,
        ...(msg.state !== undefined ? { state: msg.state } : {}),
        shouldTransition: currentState !== 'playing_movementAnim',
      };
    case 'chat':
      return { kind: 'chat', playerId: msg.playerId, text: msg.text };
    case 'pong':
      return {
        kind: 'pong',
        latencyMs: msg.t > 0 ? nowMs - msg.t : null,
      };
    case 'opponentStatus':
      return {
        kind: 'opponentStatus',
        status: msg.status,
        graceDeadlineMs: msg.graceDeadlineMs,
      };
    default: {
      const _exhaustive: never = msg;
      return _exhaustive;
    }
  }
};
