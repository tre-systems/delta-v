import { validateClientMessage } from '../../shared/protocol';
import {
  ErrorCode,
  type GameState,
  type PlayerId,
  type Result,
} from '../../shared/types/domain';
import type { C2S, S2C } from '../../shared/types/protocol';
import { isObject } from '../../shared/util';
import type { AuxMessage, GameStateActionMessage } from './actions';
import { DISCONNECT_GRACE_MS } from './session';
import { isDurableObjectCodeUpdateError } from './telemetry';

export const WS_MSG_RATE_LIMIT = 10;
export const WS_MSG_RATE_WINDOW_MS = 1_000;
export const CHAT_RATE_LIMIT_MS = 500;
export const WS_MAX_MESSAGE_BYTES = 8 * 1024;

type SocketParseError = {
  message: string;
  code: ErrorCode;
};

interface RateWindow {
  count: number;
  windowStart: number;
}

export const applySocketRateLimit = (
  ws: WebSocket,
  now: number,
  msgRates: WeakMap<WebSocket, RateWindow>,
): boolean => {
  const rate = msgRates.get(ws);

  if (rate && now - rate.windowStart < WS_MSG_RATE_WINDOW_MS) {
    rate.count++;

    if (rate.count > WS_MSG_RATE_LIMIT) {
      try {
        ws.close(1008, 'Rate limit exceeded');
      } catch {}
      return false;
    }
    return true;
  }

  msgRates.set(ws, {
    count: 1,
    windowStart: now,
  });
  return true;
};

const isUnknownMessageTypeError = (error: string): boolean =>
  error.startsWith('Unknown message type:');

const classifyValidatedClientMessageError = (
  raw: unknown,
  error: string,
): SocketParseError => {
  if (
    isObject(raw) &&
    raw.type === 'chat' &&
    typeof raw.text === 'string' &&
    raw.text.trim().length > 200
  ) {
    return {
      message: 'Chat message exceeds the 200-character limit',
      code: ErrorCode.CHAT_TOO_LONG,
    };
  }

  if (isUnknownMessageTypeError(error)) {
    return {
      message: error,
      code: ErrorCode.UNKNOWN_ACTION_TYPE,
    };
  }

  return {
    message: error,
    code: ErrorCode.INVALID_INPUT,
  };
};

export const parseClientSocketMessage = (
  message: string,
): Result<C2S, SocketParseError> => {
  if (message.length > WS_MAX_MESSAGE_BYTES) {
    return {
      ok: false,
      error: {
        message: `Message exceeds the ${WS_MAX_MESSAGE_BYTES}-byte limit`,
        code: ErrorCode.INVALID_INPUT,
      },
    };
  }

  let raw: unknown;
  try {
    raw = JSON.parse(message);
  } catch {
    return {
      ok: false,
      error: {
        message: 'Invalid JSON',
        code: ErrorCode.MALFORMED_JSON,
      },
    };
  }

  const parsed = validateClientMessage(raw);
  if (!parsed.ok) {
    return {
      ok: false,
      error: classifyValidatedClientMessageError(raw, parsed.error),
    };
  }
  return { ok: true, value: parsed.value };
};

export interface AuxMessageDeps {
  ws: WebSocket;
  playerId: PlayerId;
  msg: AuxMessage;
  lastChatAt: Map<number, number>;
  send: (ws: WebSocket, msg: S2C) => void;
  broadcast: (msg: S2C) => void;
  handleRematch: (playerId: PlayerId, ws: WebSocket) => Promise<void>;
}

const AUX_MESSAGE_HANDLERS = {
  rematch: async (
    deps: AuxMessageDeps & { msg: Extract<AuxMessage, { type: 'rematch' }> },
  ) => {
    await deps.handleRematch(deps.playerId, deps.ws);
  },
  chat: async (
    deps: AuxMessageDeps & { msg: Extract<AuxMessage, { type: 'chat' }> },
  ) => {
    const chatTime = Date.now();
    const last = deps.lastChatAt.get(deps.playerId) ?? 0;

    if (chatTime - last < CHAT_RATE_LIMIT_MS) {
      return;
    }

    deps.lastChatAt.set(deps.playerId, chatTime);

    deps.broadcast({
      type: 'chat',
      playerId: deps.playerId,
      text: deps.msg.text,
    });
  },
  ping: (
    deps: AuxMessageDeps & { msg: Extract<AuxMessage, { type: 'ping' }> },
  ) => {
    deps.send(deps.ws, { type: 'pong', t: deps.msg.t });
  },
} satisfies {
  [T in AuxMessage['type']]: (
    deps: AuxMessageDeps & { msg: Extract<AuxMessage, { type: T }> },
  ) => Promise<void> | void;
};

export const dispatchAuxMessage = async (
  deps: AuxMessageDeps,
): Promise<void> => {
  const handler = AUX_MESSAGE_HANDLERS[deps.msg.type] as (
    deps: AuxMessageDeps,
  ) => Promise<void> | void;

  await handler(deps);
};

export type GameDoWebSocketMessageDeps = {
  msgRates: WeakMap<WebSocket, { count: number; windowStart: number }>;
  getPlayerId: (ws: WebSocket) => PlayerId | null;
  isSpectatorSocket: (ws: WebSocket) => boolean;
  touchInactivity: () => Promise<void>;
  send: (ws: WebSocket, msg: S2C) => void;
  isGameStateActionMessage: (message: C2S) => message is GameStateActionMessage;
  dispatchGameStateAction: (
    playerId: PlayerId,
    ws: WebSocket,
    msg: GameStateActionMessage,
  ) => Promise<void>;
  dispatchAuxMessage: (
    ws: WebSocket,
    playerId: PlayerId,
    msg: AuxMessage,
  ) => Promise<void>;
};

const sendInvalidSocketMessageError = (
  deps: Pick<GameDoWebSocketMessageDeps, 'send'>,
  ws: WebSocket,
  message: string,
  code: ErrorCode,
): void => {
  deps.send(ws, {
    type: 'error',
    message,
    code,
  });
};

const handleSpectatorSocketMessage = async (
  deps: Pick<
    GameDoWebSocketMessageDeps,
    'isSpectatorSocket' | 'touchInactivity' | 'send'
  >,
  ws: WebSocket,
  msg: C2S,
): Promise<void> => {
  if (!deps.isSpectatorSocket(ws) || msg.type !== 'ping') {
    return;
  }

  await deps.touchInactivity();
  deps.send(ws, { type: 'pong', t: msg.t });
};

const dispatchPlayerSocketMessage = async (
  deps: Pick<
    GameDoWebSocketMessageDeps,
    | 'touchInactivity'
    | 'isGameStateActionMessage'
    | 'dispatchGameStateAction'
    | 'dispatchAuxMessage'
  >,
  ws: WebSocket,
  playerId: PlayerId,
  msg: C2S,
): Promise<void> => {
  await deps.touchInactivity();

  if (deps.isGameStateActionMessage(msg)) {
    await deps.dispatchGameStateAction(playerId, ws, msg);
    return;
  }

  await deps.dispatchAuxMessage(ws, playerId, msg);
};

// Minimal helper: if a handler deeper in the stack throws an Error enriched
// with a `code` that matches one of the protocol ErrorCode values, surface
// it. Anything else falls back to the caller's default.
const extractErrorCode = (error: unknown): ErrorCode | null => {
  if (!error || typeof error !== 'object') return null;
  const code = (error as { code?: unknown }).code;
  if (typeof code !== 'string') return null;
  const values = Object.values(ErrorCode) as string[];
  return values.includes(code) ? (code as ErrorCode) : null;
};

export const handleGameDoWebSocketMessage = async (
  deps: GameDoWebSocketMessageDeps,
  ws: WebSocket,
  message: string | ArrayBuffer,
): Promise<void> => {
  if (typeof message !== 'string') return;

  if (!applySocketRateLimit(ws, Date.now(), deps.msgRates)) {
    return;
  }

  const parsed = parseClientSocketMessage(message);

  if (!parsed.ok) {
    sendInvalidSocketMessageError(
      deps,
      ws,
      parsed.error.message,
      parsed.error.code,
    );
    return;
  }

  const msg: C2S = parsed.value;
  const playerId = deps.getPlayerId(ws);

  if (playerId === null) {
    await handleSpectatorSocketMessage(deps, ws, msg);
    return;
  }

  try {
    await dispatchPlayerSocketMessage(deps, ws, playerId, msg);
  } catch (error) {
    if (isDurableObjectCodeUpdateError(error)) {
      throw error;
    }
    console.error('Unhandled websocket message error', error);
    const code = extractErrorCode(error) ?? ErrorCode.STATE_CONFLICT;
    const message =
      error instanceof Error && error.message
        ? error.message
        : 'Internal server error';
    deps.send(ws, {
      type: 'error',
      message,
      code,
    });
  }
};

export type GameDoWebSocketCloseDeps = {
  consumeReplacedSocket: (ws: WebSocket) => boolean;
  getPlayerId: (ws: WebSocket) => PlayerId | null;
  getCurrentGameState: () => Promise<GameState | null>;
  shouldTrackDisconnectForPlayer: (playerId: PlayerId) => Promise<boolean>;
  setDisconnectMarker: (playerId: PlayerId) => Promise<void>;
  broadcast: (msg: S2C) => void;
};

export const handleGameDoWebSocketClose = async (
  deps: GameDoWebSocketCloseDeps,
  ws: WebSocket,
): Promise<void> => {
  if (deps.consumeReplacedSocket(ws)) {
    return;
  }
  const playerId = deps.getPlayerId(ws);
  const gameState = await deps.getCurrentGameState();
  if (!gameState || gameState.phase === 'gameOver') {
    return;
  }
  if (playerId !== null) {
    if (!(await deps.shouldTrackDisconnectForPlayer(playerId))) {
      return;
    }
    await deps.setDisconnectMarker(playerId);
    deps.broadcast({
      type: 'opponentStatus',
      status: 'disconnected',
      graceDeadlineMs: Date.now() + DISCONNECT_GRACE_MS,
    });
  }
};
