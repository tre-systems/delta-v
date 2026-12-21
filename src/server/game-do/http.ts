import {
  filterStateForPlayer,
  type ViewerId,
} from '../../shared/engine/game-engine';
import type { GameId, PlayerToken } from '../../shared/ids';
import { SCENARIOS, type ScenarioKey } from '../../shared/map-data';
import {
  ErrorCode,
  type GameState,
  type PlayerId,
  type Result,
} from '../../shared/types/domain';
import type { S2C } from '../../shared/types/protocol';
import {
  createRoomConfig,
  generatePlayerToken,
  parseInitPayload,
  type RoomConfig,
  type SeatAssignmentDecision,
  type SeatAssignmentInput,
} from '../protocol';
import {
  getProjectedCurrentState,
  getProjectedReplayTimeline,
  getReplayViewerId,
} from './archive';
import { shouldClearDisconnectMarker } from './session';

const MAX_SPECTATORS_PER_ROOM = 8;

export interface JoinAttemptSuccess {
  roomConfig: RoomConfig;
  playerId: 0 | 1;
  issueNewToken: boolean;
  disconnectedPlayer: PlayerId | null;
  seatOpen: [boolean, boolean];
}

type ResolveJoinDeps = {
  getRoomConfig: () => Promise<RoomConfig | null>;
  isRoomArchived: () => Promise<boolean>;
  getDisconnectedPlayer: () => Promise<PlayerId | null>;
  getSeatOpen: () => [boolean, boolean];
  isValidPlayerToken: (token: string) => token is PlayerToken;
  resolveSeatAssignment: (input: {
    presentedToken: SeatAssignmentInput['presentedToken'];
    disconnectedPlayer: SeatAssignmentInput['disconnectedPlayer'];
    seatOpen: SeatAssignmentInput['seatOpen'];
    playerTokens: SeatAssignmentInput['playerTokens'];
  }) => SeatAssignmentDecision;
};

export const resolveJoinAttempt = async (
  deps: ResolveJoinDeps,
  presentedTokenRaw: string | null,
): Promise<Result<JoinAttemptSuccess, Response>> => {
  const roomConfig = await deps.getRoomConfig();

  if (!roomConfig) {
    return {
      ok: false,
      error: Response.json(
        { code: ErrorCode.ROOM_NOT_FOUND, message: 'Game not found' },
        { status: 404 },
      ),
    };
  }

  if (
    presentedTokenRaw !== null &&
    !deps.isValidPlayerToken(presentedTokenRaw)
  ) {
    return {
      ok: false,
      error: new Response('Invalid player token', { status: 400 }),
    };
  }

  if (await deps.isRoomArchived()) {
    return {
      ok: false,
      error: Response.json(
        { code: ErrorCode.GAME_COMPLETED, message: 'Game already completed' },
        { status: 410 },
      ),
    };
  }

  const disconnectedPlayer = await deps.getDisconnectedPlayer();
  const seatOpen = deps.getSeatOpen();
  const seatDecision = deps.resolveSeatAssignment({
    presentedToken: presentedTokenRaw,
    disconnectedPlayer,
    seatOpen,
    playerTokens: roomConfig.playerTokens,
  });

  if (seatDecision.type === 'reject') {
    const code = seatDecision.status === 409 ? ErrorCode.ROOM_FULL : undefined;
    return {
      ok: false,
      error:
        code !== undefined
          ? Response.json(
              { code, message: seatDecision.message },
              { status: seatDecision.status },
            )
          : new Response(seatDecision.message, {
              status: seatDecision.status,
            }),
    };
  }

  return {
    ok: true,
    value: {
      roomConfig,
      playerId: seatDecision.playerId,
      issueNewToken: seatDecision.issueNewToken,
      disconnectedPlayer,
      seatOpen,
    },
  };
};

type HandleInitDeps = {
  getRoomConfig: () => Promise<RoomConfig | null>;
  saveRoomConfig: (config: RoomConfig) => Promise<void>;
  setGameCode: (code: string) => Promise<void>;
  touchInactivity: () => Promise<void>;
};

export const handleInitRequest = async (
  deps: HandleInitDeps,
  request: Request,
): Promise<Response> => {
  const existing = await deps.getRoomConfig();

  if (existing) {
    return new Response('Room already initialized', {
      status: 409,
    });
  }

  let payload: unknown;

  try {
    payload = await request.json();
  } catch {
    return new Response('Invalid init payload', {
      status: 400,
    });
  }

  const parsed = parseInitPayload(
    payload,
    Object.keys(SCENARIOS) as ScenarioKey[],
  );

  if (!parsed.ok) {
    return new Response(parsed.error, { status: 400 });
  }

  const roomConfig = createRoomConfig(parsed.value);
  await deps.saveRoomConfig(roomConfig);
  await deps.setGameCode(roomConfig.code);
  await deps.touchInactivity();

  return Response.json({ ok: true }, { status: 201 });
};

type HandleJoinCheckDeps = {
  resolveJoinAttempt: (
    playerToken: string | null,
  ) => Promise<Result<JoinAttemptSuccess, Response>>;
};

export const handleJoinCheckRequest = async (
  deps: HandleJoinCheckDeps,
  request: Request,
): Promise<Response> => {
  const playerToken = new URL(request.url).searchParams.get('playerToken');
  const joinAttempt = await deps.resolveJoinAttempt(playerToken);

  return joinAttempt.ok
    ? Response.json(
        {
          ok: true,
          scenario: joinAttempt.value.roomConfig.scenario,
          seatStatus:
            joinAttempt.value.roomConfig.playerTokens[1] === null
              ? 'host-only'
              : joinAttempt.value.seatOpen.some(Boolean)
                ? 'open'
                : 'full',
        },
        { status: 200 },
      )
    : joinAttempt.error;
};

type HandleReplayDeps = {
  storage: DurableObjectStorage;
  getRoomConfig: () => Promise<RoomConfig | null>;
  getLatestGameId: () => Promise<GameId | null>;
  touchInactivity: () => Promise<void>;
};

export const handleReplayRequest = async (
  deps: HandleReplayDeps,
  request: Request,
): Promise<Response> => {
  const roomConfig = await deps.getRoomConfig();

  if (!roomConfig) {
    return new Response('Game not found', {
      status: 404,
    });
  }

  const requestUrl = new URL(request.url);
  const viewerId: ViewerId | null = getReplayViewerId(
    roomConfig,
    requestUrl.searchParams.get('playerToken'),
    requestUrl.searchParams.get('viewer'),
  );

  if (viewerId === null) {
    return new Response('Invalid player token', {
      status: 403,
    });
  }

  const gameId =
    (requestUrl.searchParams.get('gameId') as GameId | null) ??
    (await deps.getLatestGameId());

  if (!gameId) {
    return new Response('Replay not found', {
      status: 404,
    });
  }

  const timeline = await getProjectedReplayTimeline(
    deps.storage,
    gameId,
    viewerId,
  );

  if (!timeline) {
    return new Response('Replay not found', {
      status: 404,
    });
  }

  if (viewerId !== 'spectator') {
    await deps.touchInactivity();
  }

  // Completed public spectator replays are immutable — cache at the CDN.
  // Token-authenticated player replays stay private because they can include
  // seat-scoped hidden identity fields.
  const lastEntry = timeline.entries.at(-1);
  const terminal = lastEntry?.message.state.phase === 'gameOver';
  const cacheControl =
    viewerId !== 'spectator'
      ? 'private, no-store'
      : terminal
        ? 'public, max-age=60, s-maxage=3600'
        : 'no-store';

  return Response.json(timeline, {
    headers: { 'Cache-Control': cacheControl },
  });
};

const isSpectatorRequest = (url: URL): boolean => {
  if (url.searchParams.get('viewer') === 'spectator') {
    return true;
  }

  const spectator = url.searchParams.get('spectator');
  return (
    spectator !== null &&
    !['', '0', 'false', 'no'].includes(spectator.trim().toLowerCase())
  );
};

export type GameDoFetchDeps = {
  handleInit: (request: Request) => Promise<Response>;
  handleJoinCheck: (request: Request) => Promise<Response>;
  handleReplayRequest: (request: Request) => Promise<Response>;
  handleMcpRequest: (request: Request) => Promise<Response | null>;
  resolveJoinAttempt: (
    presentedTokenRaw: string | null,
  ) => Promise<Result<JoinAttemptSuccess, Response>>;
  getConnectedSeatCountAfterJoin: (
    seatOpen: [boolean, boolean],
    playerId: 0 | 1,
  ) => number;
  isAgentSeat: (playerId: 0 | 1) => Promise<boolean>;
  saveRoomConfig: (roomConfig: RoomConfig) => Promise<void>;
  clearDisconnectMarker: () => Promise<void>;
  replacePlayerSockets: (playerId: 0 | 1) => void;
  send: (ws: WebSocket, msg: S2C) => void;
  broadcast: (msg: S2C) => void;
  getLatestGameId: () => Promise<GameId | null>;
  getCurrentGameState?: () => Promise<GameState | null>;
  storage: DurableObjectStorage;
  initGame: () => Promise<void>;
  touchInactivity: () => Promise<void>;
  acceptWebSocket: (server: WebSocket, tags: string[]) => void;
  getRoomConfig: () => Promise<RoomConfig | null>;
  getSpectatorCount: () => number;
};

const loadViewerState = async (
  deps: GameDoFetchDeps,
  viewer: ViewerId,
): Promise<GameState | null> => {
  if (deps.getCurrentGameState) {
    const state = await deps.getCurrentGameState();
    return state ? filterStateForPlayer(state, viewer) : null;
  }
  const latestGameId = await deps.getLatestGameId();
  return latestGameId
    ? getProjectedCurrentState(deps.storage, latestGameId, viewer)
    : null;
};

export const handleGameDoFetch = async (
  deps: GameDoFetchDeps,
  request: Request,
): Promise<Response> => {
  const url = new URL(request.url);

  if (url.pathname === '/init' && request.method === 'POST') {
    return deps.handleInit(request);
  }

  if (url.pathname === '/join' && request.method === 'GET') {
    return deps.handleJoinCheck(request);
  }

  if (url.pathname === '/replay' && request.method === 'GET') {
    return deps.handleReplayRequest(request);
  }

  if (url.pathname.startsWith('/mcp/')) {
    const mcpResponse = await deps.handleMcpRequest(request);
    if (mcpResponse) return mcpResponse;
    return new Response('Not Found', { status: 404 });
  }

  const upgradeHeader = request.headers.get('Upgrade');

  if (upgradeHeader !== 'websocket') {
    return new Response('Expected WebSocket', {
      status: 426,
    });
  }
  if (isSpectatorRequest(url)) {
    const roomConfig = await deps.getRoomConfig();

    if (!roomConfig) {
      return new Response('Game not found', {
        status: 404,
      });
    }

    if (deps.getSpectatorCount() >= MAX_SPECTATORS_PER_ROOM) {
      return new Response('Spectator capacity reached', {
        status: 429,
        headers: { 'Retry-After': '60' },
      });
    }

    const pair = new WebSocketPair();
    const [client, server] = Object.values(pair);
    deps.acceptWebSocket(server, ['spectator']);
    deps.send(server, {
      type: 'spectatorWelcome',
      code: roomConfig.code,
    });
    const spectatorState = await loadViewerState(deps, 'spectator');

    if (spectatorState) {
      deps.send(server, {
        type: 'gameStart',
        state: spectatorState,
      });
    }
    return new Response(null, {
      status: 101,
      webSocket: client,
    });
  }
  const presentedTokenRaw = url.searchParams.get('playerToken');
  const joinAttempt = await deps.resolveJoinAttempt(presentedTokenRaw);

  if (!joinAttempt.ok) {
    return joinAttempt.error;
  }
  const { roomConfig, playerId, issueNewToken, disconnectedPlayer, seatOpen } =
    joinAttempt.value;
  const connectedSeatCountAfterJoin = deps.getConnectedSeatCountAfterJoin(
    seatOpen,
    playerId,
  );

  if (issueNewToken) {
    roomConfig.playerTokens[playerId] = generatePlayerToken();
    await deps.saveRoomConfig(roomConfig);
  }
  const playerToken = roomConfig.playerTokens[playerId];

  if (!playerToken) {
    return new Response('Player token unavailable', {
      status: 500,
    });
  }

  if (shouldClearDisconnectMarker(disconnectedPlayer, playerId)) {
    await deps.clearDisconnectMarker();
    deps.broadcast({ type: 'opponentStatus', status: 'reconnected' });
  }
  deps.replacePlayerSockets(playerId);
  const pair = new WebSocketPair();
  const [client, server] = Object.values(pair);
  deps.acceptWebSocket(server, [`player:${playerId}`]);
  deps.send(server, {
    type: 'welcome',
    playerId,
    code: roomConfig.code,
    playerToken,
  });
  const reconnectState = await loadViewerState(deps, playerId);

  if (reconnectState) {
    deps.send(server, {
      type: 'gameStart',
      state: reconnectState,
    });
  }
  const opponentId = playerId === 0 ? 1 : 0;
  const shouldStartImmediately =
    !reconnectState &&
    (connectedSeatCountAfterJoin >= 2 || (await deps.isAgentSeat(opponentId)));

  if (shouldStartImmediately) {
    deps.broadcast({ type: 'matchFound' });
    await deps.initGame();
  }
  await deps.touchInactivity();
  return new Response(null, {
    status: 101,
    webSocket: client,
  });
};
